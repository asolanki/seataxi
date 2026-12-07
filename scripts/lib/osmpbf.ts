/**
 * OSM PBF reader: the metro pipeline's replacement for Overpass downloads.
 *
 * `loadOsm()` in mapdata.ts parses the JSON that Overpass prints. At metro scale (Bellevue,
 * Redmond, SeaTac) that download is 64 MB for the core alone, Overpass throttles large queries and
 * a failed request throws away everything it had streamed. A Geofabrik .osm.pbf clipped with
 * `osmium extract` is the same OpenStreetMap data in a sorted, compressed, replayable file, so the
 * loader here walks the protobuf blocks directly and hands back the exact `OsmData` shape the rest
 * of the build already consumes.
 *
 * Memory: nodes live in three typed arrays and are referenced by id, so a 4M-node metro clip costs
 * ~64 MB instead of the ~500 MB a Map<number, [x, z]> of the same nodes would. Only nodes that a
 * kept way or a kept relation actually uses are materialised into the Maps the builders read.
 */
import { closeSync, openSync, readSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { project, type OsmData, type OsmRelation, type OsmWay, type Tags } from './mapdata.ts';

/** A cursor over one protobuf message. */
class Buf {
  pos = 0;

  constructor(readonly b: Buffer) {}

  varint(): number {
    let result = 0;
    let mul = 1;
    for (;;) {
      const c = this.b[this.pos++];
      if (c === undefined) throw new Error('pbf: varint past end of message');
      result += (c & 0x7f) * mul;
      if (c < 0x80) return result;
      mul *= 128;
      if (mul > 2 ** 56) throw new Error('pbf: varint too long');
    }
  }

  /** sint64: the low bit is the sign. Plain arithmetic, because OSM ids exceed 2^31. */
  zigzag(): number {
    const n = this.varint();
    return n % 2 ? -(n + 1) / 2 : n / 2;
  }

  bytes(): Buffer {
    const len = this.varint();
    const start = this.pos;
    this.pos += len;
    if (this.pos > this.b.length) throw new Error('pbf: field past end of message');
    return this.b.subarray(start, this.pos);
  }

  /**
   * Iterate one protobuf message: fn(field number, wire type, cursor). A field the callback
   * ignores is skipped here; otherwise an unknown varint (the BlobHeader's indexdata, say) would
   * leave the cursor inside its payload and every later field would be nonsense.
   */
  fields(fn: (field: number, wire: number, r: Buf) => void) {
    while (this.pos < this.b.length) {
      const key = this.varint();
      const field = Math.floor(key / 8);
      const wire = key % 8;
      if (wire === 0 || wire === 2) {
        const before = this.pos;
        fn(field, wire, this);
        if (this.pos === before) {
          if (wire === 0) this.varint();
          else this.bytes();
          if (this.pos > this.b.length) throw new Error('pbf: field past end of message');
        }
      } else if (wire === 1) this.pos += 8;
      else if (wire === 5) this.pos += 4;
      else throw new Error(`pbf: unsupported wire type ${wire} at ${this.pos}/${this.b.length} field ${field} hex ${this.b.subarray(Math.max(0, this.pos - 8), this.pos + 8).toString('hex')}`);
    }
  }

  /** Iterate a packed varint field's payload (the length varint itself is not payload). */
  packed(fn: (value: number) => void) {
    const len = this.varint();
    const end = this.pos + len;
    if (end > this.b.length) throw new Error('pbf: packed field past end of message');
    while (this.pos < end) fn(this.varint());
  }

  packedZigzag(fn: (value: number) => void) {
    const len = this.varint();
    const end = this.pos + len;
    if (end > this.b.length) throw new Error('pbf: packed field past end of message');
    while (this.pos < end) fn(this.zigzag());
  }
}

/** A tag predicate: true keeps the element. Mirrors the positive selectors of the Overpass query. */
export type TagFilter = (tags: Tags) => boolean;

export interface OsmFilter {
  node: TagFilter;
  way: TagFilter;
  relation: TagFilter;
}

const has = (tags: Tags, key: string) => tags[key] !== undefined;
const oneOf = (tags: Tags, key: string, values: string[]) => values.includes(tags[key] ?? '');

/**
 * The tag classes the core build asks Overpass for (fetch-data.ts `osmQuery`), expressed as
 * predicates: the parity harness runs this over today's AREA and compares it with osm.json.
 */
export const CORE_OSM_FILTER: OsmFilter = {
  node: (t) =>
    (t.railway === 'station' || t.railway === 'monorail')
    || t.natural === 'tree'
    || oneOf(t, 'highway', ['traffic_signals', 'crossing', 'street_lamp', 'stop', 'give_way'])
    || has(t, 'shop')
    || has(t, 'amenity')
    || oneOf(t, 'tourism', ['artwork', 'attraction', 'viewpoint', 'museum', 'gallery', 'information'])
    || has(t, 'historic')
    || oneOf(t, 'man_made', ['tower', 'mast', 'monitoring_station']),
  way: (t) =>
    has(t, 'highway')
    || oneOf(t, 'railway', ['monorail', 'light_rail', 'rail', 'subway'])
    || has(t, 'building')
    || has(t, 'building:part')
    || oneOf(t, 'leisure', ['park', 'garden', 'playground', 'pitch'])
    || oneOf(t, 'landuse', ['grass', 'recreation_ground', 'cemetery', 'forest', 'meadow'])
    || oneOf(t, 'natural', ['coastline', 'water', 'wood', 'scrub'])
    || oneOf(t, 'man_made', ['pier', 'breakwater'])
    || has(t, 'shop')
    || has(t, 'amenity')
    || oneOf(t, 'tourism', ['artwork', 'attraction', 'museum'])
    || has(t, 'historic'),
  relation: (t) =>
    has(t, 'building')
    || t.leisure === 'park'
    || t.natural === 'water',
};

/**
 * What a cell build reads: the core classes plus the park details the core gets from its second
 * Overpass query (fetch-data.ts `parkDetailQuery`, committed as scripts/data/osm-parks.json).
 */
export const CELL_OSM_FILTER: OsmFilter = {
  node: (t) =>
    CORE_OSM_FILTER.node(t)
    || oneOf(t, 'leisure', ['picnic_table', 'fitness_station', 'firepit'])
    || has(t, 'playground')
    || oneOf(t, 'natural', ['rock', 'stone']),
  way: (t) =>
    CORE_OSM_FILTER.way(t)
    || has(t, 'playground')
    || oneOf(t, 'leisure', ['fitness_station', 'dog_park'])
    || t.natural === 'tree_row',
  relation: CORE_OSM_FILTER.relation,
};

/** Element counts and growth: typed arrays grow by doubling; only used nodes become Maps. */
const NODE_SEED = 1 << 20;

/** A tight table of the ways kept during parse, before relation closure decides the final set. */
interface WayRow {
  id: number;
  refs: number[];
  tags: Tags;
}

/**
 * Read a .osm.pbf into OsmData. Without a filter every node, way and relation is kept, and tags
 * are `{}` where the file has none (loadOsm does the same). With a filter, selected elements plus
 * the nodes/members they reference are kept, exactly as Overpass's `out body; >;` recursion does.
 */
export function loadOsmPbf(file: string, filter?: OsmFilter): OsmData {
  const fd = openSync(file, 'r');
  try {
    return readAll(fd, filter);
  } finally {
    closeSync(fd);
  }
}

function readAll(fd: number, filter?: OsmFilter): OsmData {
  let nodeCap = NODE_SEED;
  let nodeN = 0;
  let nodeIds = new Float64Array(nodeCap);
  let nodeLat = new Int32Array(nodeCap);
  let nodeLon = new Int32Array(nodeCap);
  const nodeTags = new Map<number, Tags>();

  const ways: WayRow[] = [];
  const relations: OsmRelation[] = [];
  const packed: number[] = [];

  const addNode = (id: number, latDeg: number, lonDeg: number, tags: Tags | null) => {
    // The way refs are resolved by binary search, so a file that is not sorted would silently
    // lose nodes (and with them geometry). Fail loudly instead.
    if (nodeN && id <= nodeIds[nodeN - 1]) throw new Error(`pbf: nodes out of order at ${id} (after ${nodeIds[nodeN - 1]})`);
    if (nodeN === nodeCap) {
      nodeCap *= 2;
      const ids = new Float64Array(nodeCap);
      ids.set(nodeIds);
      nodeIds = ids;
      const lat = new Int32Array(nodeCap);
      lat.set(nodeLat);
      nodeLat = lat;
      const lon = new Int32Array(nodeCap);
      lon.set(nodeLon);
      nodeLon = lon;
    }
    nodeIds[nodeN] = id;
    nodeLat[nodeN] = Math.round(latDeg * 1e7);
    nodeLon[nodeN] = Math.round(lonDeg * 1e7);
    nodeN++;
    if (tags && (!filter || filter.node(tags))) nodeTags.set(id, tags);
  };

  /** Binary search the sorted node table; -1 when the node is outside the clip. */
  const nodeIndex = (id: number): number => {
    let lo = 0;
    let hi = nodeN - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const v = nodeIds[mid];
      if (v === id) return mid;
      if (v < id) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  };

  const addWay = (id: number, tags: Tags | null) => {
    ways.push({ id, refs: packed.slice(), tags: tags ?? {} });
  };

  // ---- file loop: [uint32 header length][BlobHeader][Blob] ----
  const head = Buffer.alloc(4);
  let at = 0;
  const readExact = (n: number): Buffer => {
    const b = Buffer.allocUnsafe(n);
    let got = 0;
    while (got < n) {
      const r = readSync(fd, b, got, n - got, at + got);
      if (r === 0) throw new Error(`pbf: unexpected EOF at ${at + got}`);
      got += r;
    }
    at += n;
    return b;
  };

  while (readSync(fd, head, 0, 4, at) === 4) {
    at += 4;
    const headerLen = head.readUInt32BE(0);
    const header = new Buf(readExact(headerLen));
    let type = '';
    let dataSize = 0;
    header.fields((field, wire, r) => {
      if (field === 1 && wire === 2) type = r.bytes().toString('utf8');
      else if (field === 3 && wire === 0) dataSize = r.varint();
    });
    const blob = new Buf(readExact(dataSize));
    const inflated: { raw?: Buffer; rawSize: number } = { rawSize: 0 };
    blob.fields((field, wire, r) => {
      if (field === 1 && wire === 2) inflated.raw = r.bytes();
      else if (field === 2 && wire === 0) inflated.rawSize = r.varint();
      else if (field === 3 && wire === 2) inflated.raw = inflateSync(r.bytes());
      else if (field === 4) throw new Error('pbf: lzma blobs are not supported (osmium cat -o ... first)');
      else if (field === 5) throw new Error('pbf: bzip2 blobs are not supported (osmium cat -o ... first)');
    });
    const raw = inflated.raw;
    if (!raw) throw new Error(`pbf: ${type} blob has no data`);
    if (inflated.rawSize && raw.length !== inflated.rawSize) throw new Error(`pbf: ${type} blob inflated to ${raw.length}, header says ${inflated.rawSize}`);
    if (type !== 'OSMData') continue; // OSMHeader declares required features; nothing to build from.

    parseBlock(raw, packed, addNode, addWay, (id, members, tags) => relations.push({ id, members, tags: tags ?? {} }));
  }

  // ---- relation selection and member closure ----
  const keepRel = new Set<number>();
  const relById = new Map(relations.map((r) => [r.id, r]));
  const queue: OsmRelation[] = [];
  for (const rel of relations) {
    if (filter && !filter.relation(rel.tags)) continue;
    keepRel.add(rel.id);
    queue.push(rel);
  }
  const memberWays = new Set<number>();
  const memberNodes = new Set<number>();
  for (let q = 0; q < queue.length; q++) {
    for (const m of queue[q].members) {
      if (m.type === 'way') memberWays.add(m.ref);
      else if (m.type === 'node') memberNodes.add(m.ref);
      else {
        const child = relById.get(m.ref);
        // Nested relations (a water multipolygon's island relation, say) come along wholesale.
        if (child && !keepRel.has(child.id)) {
          keepRel.add(child.id);
          queue.push(child);
        }
      }
    }
  }

  // ---- which ways survive, then which nodes ----
  const keptWays: OsmWay[] = [];
  const used = new Uint8Array(nodeN);
  const markNode = (id: number) => {
    const i = nodeIndex(id);
    if (i >= 0) used[i] = 1;
  };
  for (const way of ways) {
    const selected = !filter || (Object.keys(way.tags).length > 0 && filter.way(way.tags));
    if (!selected && !memberWays.has(way.id)) continue;
    keptWays.push({ id: way.id, nodes: way.refs, tags: selected ? way.tags : {} });
    for (const ref of way.refs) markNode(ref);
  }
  for (const id of memberNodes) markNode(id);

  // ---- materialise the node Maps the builders expect ----
  const nodes = new Map<number, [number, number]>();
  const nodeLatLon = new Map<number, [number, number]>();
  for (let i = 0; i < nodeN; i++) {
    const id = nodeIds[i];
    if (!used[i] && !nodeTags.has(id)) continue;
    const lon = nodeLon[i] / 1e7;
    const lat = nodeLat[i] / 1e7;
    nodes.set(id, project(lon, lat));
    nodeLatLon.set(id, [lon, lat]);
  }
  return {
    nodes,
    nodeTags,
    nodeLatLon,
    ways: keptWays,
    relations: relations.filter((r) => keepRel.has(r.id)),
  };
}

/** Parse one PrimitiveBlock. A sorted file puts every node before the ways that reference it. */
function parseBlock(
  raw: Buffer,
  packed: number[],
  addNode: (id: number, latDeg: number, lonDeg: number, tags: Tags | null) => void,
  addWay: (id: number, tags: Tags | null) => void,
  addRelation: (id: number, members: OsmRelation['members'], tags: Tags | null) => void,
) {
  const strings: Buffer[] = [];
  const cache = new Map<number, string>();
  const str = (i: number) => {
    let s = cache.get(i);
    if (s === undefined) {
      s = strings[i]?.toString('utf8') ?? '';
      cache.set(i, s);
    }
    return s;
  };
  let granularity = 100;
  let latOffset = 0;
  let lonOffset = 0;
  const groups: Buffer[] = [];
  const block = new Buf(raw);
  block.fields((field, wire, r) => {
    if (field === 1 && wire === 2) {
      const st = new Buf(r.bytes());
      st.fields((f, w, s) => {
        if (f === 1 && w === 2) strings.push(s.bytes());
      });
    } else if (field === 2 && wire === 2) groups.push(r.bytes());
    else if (field === 17 && wire === 0) granularity = r.varint();
    else if (field === 19 && wire === 0) latOffset = r.zigzag();
    else if (field === 20 && wire === 0) lonOffset = r.zigzag();
  });

  const readTags = (keys: number[], vals: number[]): Tags | null => {
    if (!keys.length) return null;
    const tags: Tags = {};
    for (let i = 0; i < keys.length; i++) tags[str(keys[i])] = str(vals[i]);
    return tags;
  };

  for (const gb of groups) {
    const g = new Buf(gb);
    g.fields((field, wire, r) => {
      if (field === 1 && wire === 2) {
        let id = 0;
        let lat = 0;
        let lon = 0;
        const keys: number[] = [];
        const vals: number[] = [];
        const n = new Buf(r.bytes());
        n.fields((f, w, rr) => {
          if (f === 1 && w === 0) id = rr.zigzag();
          else if (f === 2 && w === 2) rr.packed((v) => keys.push(v));
          else if (f === 3 && w === 2) rr.packed((v) => vals.push(v));
          else if (f === 8 && w === 0) lat = rr.zigzag();
          else if (f === 9 && w === 0) lon = rr.zigzag();
        });
        addNode(id, (latOffset + granularity * lat) / 1e9, (lonOffset + granularity * lon) / 1e9, readTags(keys, vals));
      } else if (field === 2 && wire === 2) {
        // DenseNodes: delta-coded ids/lats/lons; keys_vals is 0-terminated per node.
        let id = 0;
        let lat = 0;
        let lon = 0;
        const ids: number[] = [];
        const lats: number[] = [];
        const lons: number[] = [];
        const keysVals: number[] = [];
        const d = new Buf(r.bytes());
        d.fields((f, w, rr) => {
          if (f === 1 && w === 2) rr.packedZigzag((v) => { id += v; ids.push(id); });
          else if (f === 8 && w === 2) rr.packedZigzag((v) => { lat += v; lats.push(lat); });
          else if (f === 9 && w === 2) rr.packedZigzag((v) => { lon += v; lons.push(lon); });
          else if (f === 10 && w === 2) rr.packed((v) => keysVals.push(v));
        });
        let kv = 0;
        for (let i = 0; i < ids.length; i++) {
          const keys: number[] = [];
          const vals: number[] = [];
          while (kv < keysVals.length && keysVals[kv] !== 0) {
            keys.push(keysVals[kv++]);
            vals.push(keysVals[kv++]);
          }
          kv++; // the 0 terminator
          addNode(ids[i], (latOffset + granularity * lats[i]) / 1e9, (lonOffset + granularity * lons[i]) / 1e9, readTags(keys, vals));
        }
      } else if (field === 3 && wire === 2) {
        let id = 0;
        const keys: number[] = [];
        const vals: number[] = [];
        packed.length = 0;
        const w = new Buf(r.bytes());
        w.fields((f, wt, rr) => {
          // Way.id is int64 (not sint64); only the refs are delta-zigzag.
          if (f === 1 && wt === 0) id = rr.varint();
          else if (f === 2 && wt === 2) rr.packed((v) => keys.push(v));
          else if (f === 3 && wt === 2) rr.packed((v) => vals.push(v));
          else if (f === 8 && wt === 2) {
            packed.length = 0;
            let ref = 0;
            rr.packedZigzag((delta) => {
              ref += delta;
              packed.push(ref);
            });
          }
        });
        addWay(id, readTags(keys, vals));
      } else if (field === 4 && wire === 2) {
        let id = 0;
        const keys: number[] = [];
        const vals: number[] = [];
        const roles: number[] = [];
        const memids: number[] = [];
        const types: number[] = [];
        const rb = new Buf(r.bytes());
        rb.fields((f, w, rr) => {
          // Relation.id is int64; only memids are delta-zigzag.
          if (f === 1 && w === 0) id = rr.varint();
          else if (f === 2 && w === 2) rr.packed((v) => keys.push(v));
          else if (f === 3 && w === 2) rr.packed((v) => vals.push(v));
          else if (f === 8 && w === 2) rr.packed((v) => roles.push(v));
          else if (f === 9 && w === 2) rr.packedZigzag((v) => memids.push(v));
          else if (f === 10 && w === 2) rr.packed((v) => types.push(v));
        });
        let ref = 0;
        const members: OsmRelation['members'] = [];
        for (let i = 0; i < memids.length; i++) {
          ref += memids[i];
          members.push({ type: types[i] === 0 ? 'node' : types[i] === 1 ? 'way' : 'relation', ref, role: str(roles[i]) });
        }
        addRelation(id, members, readTags(keys, vals));
      }
    });
  }
}
