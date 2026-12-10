import type { GraphBuild } from './tables.ts';
import { project, type OsmData } from './mapdata.ts';
import { alongStart, signText, type Road } from './streets.ts';
import { OWNER, owns } from './lattice.ts';
import { MAP_AREAS } from '../area.ts';

/** OSM name → the name riders use. Everything here is a pickup or drop-off point. */
const DESTINATIONS = new Map([
  ['Pike Place Market', 'Pike Place Market'], ['Space Needle', 'Space Needle'], ['Seattle Great Wheel', 'Seattle Great Wheel'],
  ['Seattle Art Museum', 'Seattle Art Museum'], ['Westlake Park', 'Westlake Park'], ['Cal Anderson Park', 'Cal Anderson Park'],
  ['Paramount Theatre', 'Paramount Theatre'], ['Pacific Science Center', 'Pacific Science Center'],
  ['Seattle Convention Center Arch', 'Convention Center Arch'], ['Seattle Convention Center Summit', 'Convention Center Summit'],
  ['Amazon.com The Spheres', 'Amazon Spheres'], ['Amazon.com Day 1', 'Amazon Day 1'],
  ['Capitol Hill Light Rail Station', 'Capitol Hill Station'], ['Westlake Center', 'Westlake Center'],
  ["Dick's Drive-In - Broadway", "Dick's Drive-In Broadway"], ["Linda's Tavern", "Linda's Tavern"],
  ['Climate Pledge Arena', 'Climate Pledge Arena'], ['MoPOP: Museum of Pop Culture', 'MoPOP'], ['Gum Wall', 'Gum Wall'],
  ['Benaroya Hall', 'Benaroya Hall'], ['Pacific Place', 'Pacific Place'], ['Seattle City Hall', 'City Hall'],
  ['Bell Street Cruise Terminal', 'Pier 66 Cruise Terminal'], ['Smith Tower', 'Smith Tower'], ['Occidental Square', 'Occidental Square'],
  // The east side: Volunteer Park, 15th Ave E, Seattle U and the Central District.
  ['Volunteer Park', 'Volunteer Park'], ['Seattle Asian Art Museum', 'Seattle Asian Art Museum'],
  ['Volunteer Park Water Tower', 'Volunteer Park Water Tower'], ['Bullitt Center', 'Bullitt Center'],
  ['Miller Playfield', 'Miller Park'], ['Pratt Park', 'Pratt Park'], ["Ezell's Chicken", "Ezell's Famous Chicken"],
  // North of the Ship Canal: the artworks and venues OSM names itself.
  ['Fremont Troll', 'Fremont Troll'], ['Waiting for the Interurban', 'Waiting for the Interurban'],
  ['Fremont Rocket', 'Fremont Rocket'], ['Lenin', 'Lenin Statue'],
  ["Dick's Drive-In - Wallingford", "Dick's Drive-In Wallingford"], ['Blue Moon Tavern', 'Blue Moon Tavern'],
  ['Burke Museum of Natural History and Culture', 'Burke Museum'], ['Henry Art Gallery', 'Henry Art Gallery'],
  ['Drumheller Fountain', 'Drumheller Fountain'], ['Montlake Bridge', 'Montlake Bridge'], ['Fremont Bridge', 'Fremont Bridge'],
  // Link light rail: the 1 Line's stations inside the map, at their OSM station nodes (railway=station,
  // station=light_rail). Capitol Hill is above; UW, Chinatown-ID and Beacon Hill are in VENUES.
  ['Westlake', 'Westlake Station'], ['Symphony', 'Symphony Station'], ['Pioneer Square', 'Pioneer Square Station'],
  ['U District', 'U District Station'],
  // Shows: music venues, theatres and clubs OSM names (amenity=theatre/nightclub/arts_centre).
  ['The Crocodile', 'The Crocodile'], ['Moore Theater', 'Moore Theatre'], ['Neptune Theatre', 'Neptune Theatre'],
  ['Chop Suey', 'Chop Suey'], ['El Corazón', 'El Corazón'], ["Dimitriou's Jazz Alley", 'Jazz Alley'],
  ['The Triple Door', 'The Triple Door'], ['5th Avenue Theater', '5th Avenue Theatre'], ['McCaw Hall', 'McCaw Hall'],
  ['Q Nightclub', 'Q Nightclub'], ['Kremwerk', 'Kremwerk'], ['The Vera Project', 'The Vera Project'],
  ['Clarence S. "Hec" Edmundson Pavilion', 'Hec Ed Pavilion'],
  // Bars, one or two per neighbourhood (amenity=bar/pub), so a night out can start anywhere.
  ['Comet Tavern', 'Comet Tavern'], ['Wildrose', 'Wildrose'], ['Unicorn Bar', 'Unicorn'], ['Pony', 'Pony'], ['Canon', 'Canon'],
  ['Six Arms', 'Six Arms'], ["Shorty's", "Shorty's"], ['Rob Roy', 'Rob Roy'], ['Bathtub Gin', 'Bathtub Gin & Co.'],
  ["Merchant's Cafe and Saloon", "Merchant's Cafe"], ["Doc Maynard's Public House", "Doc Maynard's"], ['Flatstick Pub', 'Flatstick Pub'],
  ['McMenamins Queen Anne', 'McMenamins Queen Anne'], ['Eastlake Zoo Tavern', 'Eastlake Zoo Tavern'], ['The Roanoke', 'The Roanoke'],
  ['Fremont Brewing Urban Beer Garden', 'Fremont Brewing'], ['The George & Dragon Pub', 'George & Dragon Pub'],
  ['Schilling Cider House', 'Schilling Cider House'], ["Murphy's", "Murphy's Pub"], ["Al's Tavern", "Al's Tavern"],
  ['College Inn Pub', 'College Inn Pub'], ['Big Time Brewery and Alehouse', 'Big Time Brewery'], ['The Mountaineering Club', 'The Mountaineering Club'],
  ['Twilight Exit', 'Twilight Exit'], ['Bottlehouse', 'Bottlehouse'], ["Chuck's Hop Shop", "Chuck's Hop Shop"], ['The Neighbor Lady', 'The Neighbor Lady'],
  // Offices (office=company/it/research): South Lake Union's campuses and Wallingford's AI lab.
  ['Meta Dexter', 'Meta Dexter Station'], ['Meta Westlake', 'Meta Westlake'], ['Allen Institute for Brain Science', 'Allen Institute'],
  ['Allen Institute for Artificial Intelligence', 'Ai2'], ['Gates Foundation Visitor Center', 'Gates Foundation'], ['REI', 'REI Flagship'],
  // Hospitals (amenity=hospital), at their campus centroids; each snaps to its own street.
  ['Virginia Mason Hospital & Seattle Medical Center', 'Virginia Mason'], ['Swedish First Hill Medical Center', 'Swedish First Hill'],
  ['Kaiser Permanente Capitol Hill Campus', 'Kaiser Capitol Hill'], ['University of Washington Medical Center - Montlake', 'UW Medical Center'],
  // Schools (amenity=school), for the school-run fares.
  ['Lincoln High School', 'Lincoln High School'], ['The Northwest School', 'The Northwest School'], ['Seattle Academy', 'Seattle Academy'],
  ['Bush School', 'The Bush School'], ['Hamilton International Middle School', 'Hamilton Middle School'],
  // Parks, piers and the waterfront and Seattle Center sights beyond the Market.
  ['Denny Park', 'Denny Park'], ['Museum of History and Industry', 'MOHAI'], ['Center for Wooden Boats', 'Center for Wooden Boats'],
  ['Victor Steinbrueck Park', 'Victor Steinbrueck Park'], ['Waterfront Park', 'Waterfront Park'], ['Pier 62', 'Pier 62'],
  ['Louisa Boren Park', 'Louisa Boren Park'], ['Montlake Playfield', 'Montlake Playfield'], ['Chihuly Garden and Glass', 'Chihuly Garden and Glass'],
  ['Seattle Center Armory', 'Seattle Center Armory'], ['Kobe Terrace Park', 'Kobe Terrace'], ["Ivar's Acres of Clams", "Ivar's Acres of Clams"],
  ['Ye Olde Curiosity Shop', 'Ye Olde Curiosity Shop'], ["Dick's Drive-In - Queen Anne", "Dick's Drive-In Queen Anne"],
  ["Ivar's Salmon House", "Ivar's Salmon House"], ['SIFF Cinema Uptown', 'SIFF Cinema Uptown'],
  // South of Pioneer Square: the Chinatown-International District and Little Saigon, the two
  // stations, the stadium district and SoDo, north Beacon Hill and the ridge down to Mount Baker.
  ['Uwajimaya', 'Uwajimaya'], ['Hing Hay Park', 'Hing Hay Park'], ['Wing Luke Museum', 'Wing Luke Museum'],
  ['Kinokuniya', 'Kinokuniya'], ['Panama Hotel Tea & Coffee', 'Panama Hotel Tea & Coffee'], ['Seattle Pinball Museum', 'Seattle Pinball Museum'],
  ['Nippon Kan Theater', 'Nippon Kan Theater'], ['Fuji Bakery', 'Fuji Bakery'], ['Maneki', 'Maneki'], ['Dim Sum King', 'Dim Sum King'],
  ['Tamarind Tree', 'Tamarind Tree'], ['King Street Station', 'King Street Station'], ['Union Station', 'Union Station'],
  ['Klondike Gold Rush National Historical Park', 'Klondike Gold Rush Museum'], ['The Central Saloon', 'The Central Saloon'],
  ['Lowrider Brewing', 'Lowrider Brewing'], ['Elysian Fields', 'Elysian Fields'], ['Sluggers', 'Sluggers'],
  ['WaMu Theater', 'WaMu Theater'], ['Lumen Field Event Center', 'Lumen Field Event Center'], ['Showbox SoDo', 'Showbox SoDo'],
  ['Hooverville', 'Hooverville'], ['Fast Fashion Brewing', 'Fast Fashion Brewing'], ['Coast Guard Museum Northwest', 'Coast Guard Museum'],
  ['Starbucks Center', 'Starbucks Center'], ['Macrina Bakery - SODO', 'Macrina Bakery SoDo'],
  ['Dr. Jose Rizal Park', 'Jose Rizal Park'], ['Pacific Tower', 'Pacific Tower'], ['El Centro de la Raza', 'El Centro de la Raza'],
  ['Jimi Hendrix Park', 'Jimi Hendrix Park'], ['Northwest African American Museum', 'Northwest African American Museum'],
  ['Standard Brewing', 'Standard Brewing'],
]);
/**
 * Venues the OSM extract doesn't carry, at their street addresses (geocoded by hand; the place
 * snaps to the nearest named street within 200 m, so a few meters of error don't matter).
 */
const VENUES: { name: string; lon: number; lat: number; address: string }[] = [
  { name: 'Neumos', lon: -122.31948, lat: 47.61413, address: '925 E Pike St' },
  { name: 'The Showbox', lon: -122.33963, lat: 47.6086, address: '1426 1st Ave' },
  { name: 'Starbucks Reserve Roastery', lon: -122.32835, lat: 47.61405, address: '1124 Pike St' },
  { name: 'Seattle Aquarium', lon: -122.34302, lat: 47.60742, address: '1483 Alaskan Way' },
  { name: 'Colman Dock', lon: -122.33833, lat: 47.60252, address: '801 Alaskan Way (Seattle Ferry Terminal)' },
  { name: 'Harborview', lon: -122.3239, lat: 47.60412, address: '325 9th Ave (Harborview Medical Center)' },
  { name: 'Elliott Bay Book Company', lon: -122.31961, lat: 47.61464, address: '1521 10th Ave' },
  { name: 'KEXP', lon: -122.35546, lat: 47.62262, address: '472 1st Ave N' },
  { name: 'Seattle Central College', lon: -122.3214, lat: 47.6163, address: '1701 Broadway' },
  // Campuses whose OSM mapping is a relation or a scatter of buildings without one campus name.
  { name: 'Seattle University', lon: -122.3174, lat: 47.609, address: '901 12th Ave' },
  { name: 'Garfield High School', lon: -122.30188, lat: 47.60507, address: '400 23rd Ave' },
  { name: 'Swedish Cherry Hill', lon: -122.3103, lat: 47.6076, address: '500 17th Ave' },
  // Ada's Technical Books & Café, 425 15th Ave E: a Capitol Hill institution OSM does not carry
  // (the node that used to be here is gone). Geocoded by hand from the 400 block of 15th Ave E;
  // the shop snaps to 15th within 200 m, so a few metres of error do not matter.
  { name: "Ada's Technical Books", lon: -122.3128, lat: 47.6226, address: '425 15th Ave E' },
  // The east slope. The parks are OSM relations, which the POI lookup does not resolve, so they
  // are hand-geocoded to their gates: Madrona's beach at 853 Lake Washington Blvd, Leschi Park's
  // north entrance, and the marina's float. They snap to the boulevard within 200 m.
  { name: 'Madrona Park', lon: -122.2826, lat: 47.6095, address: '853 Lake Washington Blvd (beach)' },
  { name: 'Leschi Park', lon: -122.2865, lat: 47.6022, address: 'Lakeside Ave S & Lake Washington Blvd' },
  { name: 'Leschi Marina', lon: -122.2855, lat: 47.6029, address: '1301 Lake Washington Blvd (marina)' },
  // The Arboretum's Graham Visitors Center, 2300 Arboretum Dr E: Arboretum Drive is pedestrian
  // in OSM, so the place snaps to Lake Washington Blvd E at the garden gate instead.
  { name: 'Washington Park Arboretum', lon: -122.2962, lat: 47.6360, address: '2300 Arboretum Dr E' },
  // North of the Ship Canal. The relations (Gas Works, Suzzallo, Red Square, Husky Stadium) and
  // the un-mapped venues are hand-geocoded to their entrances; the campus places sit inside the
  // walkable core, and their nearest lane is within 50 m (Spokane, Pierce, Lewis lanes).
  { name: 'Gas Works Park', lon: -122.3352, lat: 47.6468, address: '2101 N Northlake Way' },
  { name: 'Suzzallo Library', lon: -122.308074, lat: 47.655779, address: '4000 15th Ave NE' },
  { name: 'Red Square', lon: -122.309407, lat: 47.656045, address: 'Central Plaza' },
  { name: 'Husky Stadium', lon: -122.301836, lat: 47.650374, address: '3800 Montlake Blvd NE' },
  { name: 'University of Washington', lon: -122.3118, lat: 47.6555, address: '1410 NE Campus Pkwy' },
  { name: 'U District', lon: -122.313152, lat: 47.661298, address: 'University Way NE & NE 45th St' },
  { name: 'Theo Chocolate', lon: -122.354073, lat: 47.651002, address: '3400 Phinney Ave N' },
  { name: 'Tableau Software', lon: -122.338384, lat: 47.647615, address: '1621 N 34th St' },
  { name: 'Google Fremont', lon: -122.350463, lat: 47.649219, address: '601 N 34th St' },
  { name: 'Adobe Fremont', lon: -122.348032, lat: 47.648043, address: '801 N 34th St' },
  { name: 'University Village', lon: -122.299114, lat: 47.662674, address: '2623 NE University Village St' },
  // The neighbourhood pickups themselves, so a fare can start on Fremont's or Wallingford's
  // spine without inventing a shop address.
  { name: 'Fremont', lon: -122.34999, lat: 47.65045, address: 'N 34th St & Fremont Ave N' },
  { name: 'Wallingford', lon: -122.33434, lat: 47.65946, address: 'N 45th St & Wallingford Ave N' },
  { name: 'Montlake', lon: -122.30304, lat: 47.64141, address: '24th Ave E & E Louisa St' },
  { name: 'Eastlake', lon: -122.3265, lat: 47.6425, address: 'Eastlake Ave E & E Lynn St' },
  // "University of Washington" is also the campus and a building in OSM, so the Link station is
  // pinned to its station node (8511481731) on Montlake Blvd NE.
  { name: 'UW Station', lon: -122.303762, lat: 47.64985, address: '3720 Montlake Blvd NE' },
  // Google's South Lake Union campus: OSM has two buildings both named "Google" (ways 562078725
  // and 562328269, 1021 Valley St); this is the west one's centroid, on Valley St.
  { name: 'Google South Lake Union', lon: -122.336311, lat: 47.625174, address: '1021 Valley St' },
  // Zillow's headquarters tower, 1301 2nd Ave (zillow.com/corp/contact): no OSM office node.
  { name: 'Zillow HQ', lon: -122.3375, lat: 47.6076, address: '1301 2nd Ave' },
  // Parks OSM maps as relations (the POI lookup reads nodes and ways), at their street entrances.
  { name: 'Olympic Sculpture Park', lon: -122.35556, lat: 47.61603, address: '2901 Western Ave (PACCAR Pavilion)' },
  { name: 'Freeway Park', lon: -122.33095, lat: 47.61066, address: '700 Seneca St' },
  { name: 'Interlaken Park', lon: -122.30873, lat: 47.63653, address: 'E Interlaken Blvd' },
  // The stadiums, at their gates: Lumen Field's north plaza on Occidental Ave S (800 Occidental
  // Ave S) and T-Mobile Park's home plate gate at 1st Ave S & Edgar Martinez Dr S (1250 1st Ave S).
  { name: 'Lumen Field', lon: -122.3330, lat: 47.5965, address: '800 Occidental Ave S (north plaza)' },
  { name: 'T-Mobile Park', lon: -122.3338, lat: 47.5905, address: '1250 1st Ave S (home plate gate)' },
  // The Link stations, at their OSM station nodes: OSM names them "International District/
  // Chinatown" and "Beacon Hill", and the latter is also the neighbourhood's name.
  { name: 'Chinatown-ID Station', lon: -122.328005, lat: 47.598321, address: '5th Ave S & S Jackson St' },
  { name: 'Beacon Hill Station', lon: -122.311794, lat: 47.579271, address: 'Beacon Ave S & S Lander St' },
  // The neighbourhood pickups: Beacon Hill's spine, Little Saigon's corner, SoDo's main street.
  { name: 'Beacon Hill', lon: -122.3137, lat: 47.5812, address: 'Beacon Ave S & 15th Ave S' },
  { name: 'Little Saigon', lon: -122.317, lat: 47.599, address: '12th Ave S & S Jackson St' },
  { name: 'SoDo', lon: -122.3342, lat: 47.5861, address: '1st Ave S & S Holgate St' },
  // Avalara's headquarters, 255 S King St (avalara.com/contact), north of Lumen Field: no OSM office node.
  { name: 'Avalara', lon: -122.3318, lat: 47.598, address: '255 S King St' },
];
/**
 * Places the core fetch's named shop/amenity/tourism nodes carry (fetch-data.ts fetches the full
 * shop and amenity sets). `near` disambiguates chains with several branches; `sign` is the
 * storefront wording city.ts paints on the host building. `osm` entries must match OSM's `name`
 * or `alt_name` exactly, so a rename upstream fails loudly instead of moving the place silently.
 */
interface PoiPlace {
  /** The name riders see. */
  name: string;
  /** OSM names that locate it (name or alt_name). */
  osm: string[];
  /** Anchor for branches of a chain, lon/lat; the nearest matching OSM element wins. */
  near?: [number, number];
  /** Storefront sign text (12 characters max), where the place has a street wall. */
  sign?: string;
}

const POI_PLACES: PoiPlace[] = [
  { name: 'Volunteer Park Conservatory', osm: ['Volunteer Park Conservatory'] },
  { name: 'Lake View Cemetery', osm: ['Lake View Cemetery'] },
  { name: 'Victrola Coffee (15th Ave E)', osm: ['Victrola Coffee Roasters'], near: [-122.312829, 47.6223517], sign: 'VICTROLA' },
  { name: 'QFC Broadway', osm: ['QFC'], near: [-122.3214738, 47.6224273], sign: 'QFC' },
  { name: "Molly Moon's Ice Cream", osm: ["Molly Moon's Homemade Ice Cream - Capitol Hill", "Molly Moon's Homemade Ice Cream"], near: [-122.319748, 47.6151243], sign: "MOLLY MOON'S" },
  { name: 'Chapel of St. Ignatius', osm: ['Chapel of Saint Ignatius'] },
  { name: 'Oddfellows Cafe', osm: ['OddFellows Cafe'], sign: 'ODDFELLOWS' },
  { name: 'Capitol Hill Farmers Market', osm: ['Capitol Hill Farmers Market'] },
  { name: 'Jimi Hendrix Statue', osm: ['The Electric Lady Studio Guitar', 'Jimi Hendrix Statue'] },
  { name: 'Elysian Brewing', osm: ['Elysian Brewing'], sign: 'ELYSIAN' },
  { name: 'Black Sun', osm: ['Black Sun'] },
  // The east slope to Lake Washington.
  { name: 'Cafe Flora', osm: ['Cafe Flora'], sign: 'CAFE FLORA' },
  { name: 'Hi-Spot Cafe', osm: ['Hi-Spot Cafe'], sign: 'HI-SPOT' },
  { name: 'Madrona Arms', osm: ['Madrona Arms'] },
  { name: 'Japanese Garden', osm: ['Japanese Garden'] },
];
/**
 * More named shopfronts, from the core fetch's shop/amenity nodes on the busiest retail
 * streets. Sign text is capped at 12 block characters (the board's 3x5 font), and each entry
 * is anchored to its own OSM node so the board lands on the host building's street wall; the
 * `near` coordinate disambiguates chains (Caffe Ladro, H Mart, Chipotle) from other branches.
 * Deliberately not every shop: one sign per block of Broadway/Pike/Pine/15th and the Market's
 * signature stalls, so the streets read as retail without a board on every building.
 */
const SHOP_SIGNS: { text: string; osm: string[]; near: [number, number] }[] = [
  // Pike Place Market.
  { text: 'PIKE FISH', osm: ['Pike Place Fish Market'], near: [-122.340729, 47.608632] },
  { text: "BEECHER'S", osm: ["Beecher's Handmade Cheese"], near: [-122.341816, 47.609582] },
  { text: 'LE PANIER', osm: ['Le Panier'], near: [-122.342277, 47.609826] },
  { text: 'MEE SUM', osm: ['Mee Sum Pastry'], near: [-122.341365, 47.609307] },
  { text: "LOWELL'S", osm: ["Lowell's"], near: [-122.341315, 47.608830] },
  { text: 'STORYVILLE', osm: ['Storyville Coffee'], near: [-122.340602, 47.608974] },
  { text: 'PIROSHKY', osm: ['Piroshky Piroshky'], near: [-122.342458, 47.609932] },
  // 1st Ave. (The Showbox has its marquee instead: landmarks.ts VENUE_LOOKS.)
  { text: 'JAPONESSA', osm: ['Japonessa'], near: [-122.339037, 47.608052] },
  { text: 'PATAGONIA', osm: ['Patagonia'], near: [-122.343901, 47.612034] },
  { text: 'BISCUIT', osm: ['Biscuit Bitch'], near: [-122.341792, 47.610399] },
  // Pike / Pine.
  { text: 'NEUMOS', osm: ['Neumos'], near: [-122.3196108, 47.613954] },
  { text: "BIG MARIO'S", osm: ["Big Mario's Pizza"], near: [-122.3189279, 47.6139808] },
  { text: 'POQUITOS', osm: ['Poquitos'], near: [-122.319201, 47.6142354] },
  { text: 'RHEIN HAUS', osm: ['Rhein Haus Seattle'], near: [-122.3165703, 47.6109242] },
  { text: 'CUPCAKE', osm: ['Cupcake Royale'], near: [-122.340543, 47.610122] },
  { text: 'H MART', osm: ['H Mart'], near: [-122.340247, 47.610309] },
  // Broadway.
  { text: 'NEIGHBOURS', osm: ['Neighbours'], near: [-122.321034, 47.614424] },
  { text: 'INSOMNIA', osm: ['Insomnia Cookies'], near: [-122.321009, 47.614535] },
  { text: 'MUD BAY', osm: ['Mud Bay'], near: [-122.320575, 47.614616] },
  { text: 'WINGSTOP', osm: ['Wingstop'], near: [-122.320613, 47.618079] },
  { text: 'CHIPOTLE', osm: ['Chipotle'], near: [-122.320971, 47.613373] },
  // 34th Ave, Madrona's one commercial block: the pub, the red room, the café, the wine bar.
  { text: 'MADRONA ARMS', osm: ['Madrona Arms'], near: [-122.2891486, 47.6127914] },
  { text: 'RED COW', osm: ['Red Cow'], near: [-122.2894550, 47.6136430] },
  { text: 'CAFE SOLEIL', osm: ['Café Soleil'], near: [-122.2891610, 47.6129956] },
  { text: 'VENDIMMIA', osm: ['Vendemmia'], near: [-122.2891364, 47.6124437] },
  // 15th Ave E.
  { text: 'BAKERY', osm: ['Bakery Nouveau'], near: [-122.312899, 47.619534] },
  { text: 'HOPVINE', osm: ['Hopvine Pub'], near: [-122.312828, 47.623369] },
  { text: 'SMITH', osm: ['Smith'], near: [-122.312523, 47.621535] },
  { text: 'LADRO', osm: ['Caffe Ladro'], near: [-122.312817, 47.622988] },
  { text: 'SPICE WAALA', osm: ['Spice Waala'], near: [-122.312486, 47.621701] },
  // North of the canal: the Wallingford storefront visitors ask for by name. (Dick's carries its
  // own signs: dicks.ts.)
  { text: 'BLUE MOON', osm: ['Blue Moon Tavern'], near: [-122.320028, 47.661524] },
  // Bars and clubs that are fare stops (DESTINATIONS): each gets its name over its own door.
  { text: 'COMET TAVERN', osm: ['Comet Tavern'], near: [-122.319632, 47.614213] },
  { text: 'WILDROSE', osm: ['Wildrose'], near: [-122.318296, 47.613971] },
  { text: 'UNICORN', osm: ['Unicorn Bar'], near: [-122.317246, 47.614234] },
  { text: 'PONY', osm: ['Pony'], near: [-122.315821, 47.613086] },
  { text: 'CANON', osm: ['Canon'], near: [-122.31645, 47.611276] },
  { text: 'SIX ARMS', osm: ['Six Arms'], near: [-122.327754, 47.614135] },
  { text: "SHORTY'S", osm: ["Shorty's"], near: [-122.346087, 47.614508] },
  { text: 'ROB ROY', osm: ['Rob Roy'], near: [-122.346605, 47.614804] },
  { text: 'BATHTUB GIN', osm: ['Bathtub Gin'], near: [-122.345004, 47.613135] },
  { text: "MERCHANT'S", osm: ["Merchant's Cafe and Saloon"], near: [-122.333441, 47.601564] },
  { text: 'DOC MAYNARDS', osm: ["Doc Maynard's Public House"], near: [-122.333801, 47.602292] },
  { text: 'FLATSTICK', osm: ['Flatstick Pub'], near: [-122.338768, 47.625015] },
  { text: 'MCMENAMINS', osm: ['McMenamins Queen Anne'], near: [-122.351754, 47.625582] },
  { text: 'ZOO TAVERN', osm: ['Eastlake Zoo Tavern'], near: [-122.3261, 47.639856] },
  { text: 'ROANOKE', osm: ['The Roanoke'], near: [-122.320285, 47.641746] },
  { text: 'FREMONT BREW', osm: ['Fremont Brewing Urban Beer Garden'], near: [-122.344374, 47.649042] },
  { text: 'SCHILLING', osm: ['Schilling Cider House'], near: [-122.349209, 47.649621] },
  { text: "MURPHY'S", osm: ["Murphy's"], near: [-122.333905, 47.661517] },
  { text: "AL'S TAVERN", osm: ["Al's Tavern"], near: [-122.33112, 47.661263] },
  { text: 'COLLEGE INN', osm: ['College Inn Pub'], near: [-122.313119, 47.655535] },
  { text: 'BIG TIME', osm: ['Big Time Brewery and Alehouse'], near: [-122.313441, 47.657858] },
  { text: 'TWILIGHT', osm: ['Twilight Exit'], near: [-122.299405, 47.60819] },
  { text: 'BOTTLEHOUSE', osm: ['Bottlehouse'], near: [-122.289007, 47.613465] },
  { text: "CHUCK'S", osm: ["Chuck's Hop Shop"], near: [-122.305732, 47.612714] },
  { text: 'CHOP SUEY', osm: ['Chop Suey'], near: [-122.314473, 47.613601] },
  { text: 'EL CORAZON', osm: ['El Corazón'], near: [-122.329315, 47.618729] },
  { text: 'JAZZ ALLEY', osm: ["Dimitriou's Jazz Alley"], near: [-122.339691, 47.614816] },
  { text: 'TRIPLE DOOR', osm: ['The Triple Door'], near: [-122.337685, 47.608644] },
  { text: 'Q NIGHTCLUB', osm: ['Q Nightclub'], near: [-122.320336, 47.613746] },
  { text: 'KREMWERK', osm: ['Kremwerk'], near: [-122.331115, 47.616899] },
  { text: "LINDA'S", osm: ["Linda's Tavern"], near: [-122.323038, 47.615044] },
  // Shops and sights that are fare stops.
  { text: 'REI', osm: ['REI'], near: [-122.329841, 47.620205] },
  { text: 'MOHAI', osm: ['Museum of History and Industry'], near: [-122.336751, 47.627511] },
  { text: "IVAR'S", osm: ["Ivar's Acres of Clams"], near: [-122.339058, 47.603995] },
  { text: 'CURIOSITY', osm: ['Ye Olde Curiosity Shop'], near: [-122.340029, 47.604315] },
  { text: "IVAR'S", osm: ["Ivar's Salmon House"], near: [-122.324027, 47.653618] },
  // The International District's storefronts and SoDo's bars.
  { text: 'UWAJIMAYA', osm: ['Uwajimaya'], near: [-122.327043, 47.596843] },
  { text: 'KINOKUNIYA', osm: ['Kinokuniya'], near: [-122.326684, 47.597336] },
  { text: 'MANEKI', osm: ['Maneki'], near: [-122.326138, 47.599748] },
  { text: 'DIM SUM KING', osm: ['Dim Sum King'], near: [-122.325584, 47.599033] },
  { text: 'FUJI BAKERY', osm: ['Fuji Bakery'], near: [-122.326534, 47.598467] },
  { text: 'TAMARIND', osm: ['Tamarind Tree'], near: [-122.317824, 47.599845] },
  { text: 'CENTRAL', osm: ['The Central Saloon'], near: [-122.334404, 47.600603] },
  { text: 'HOOVERVILLE', osm: ['Hooverville'], near: [-122.334481, 47.587563] },
  { text: 'SHOWBOX SODO', osm: ['Showbox SoDo'], near: [-122.333928, 47.588046] },
];
/**
 * The far side of the service area. Each is a real named place at the end of an exit stub, just
 * inside its ROAD CLOSED barricade; the build snaps it to that barricade's last street node.
 */
const REGION_PLACES: { name: string; lon: number; lat: number }[] = [
  // I-90 exit 6 (West Mercer Way), the first Mercer Island exit: a real island address, and the
  // one stub out there whose on-ramp is in the graph, so a fare can leave after dropping off.
  { name: 'Mercer Island', lon: -122.24783, lat: 47.5907 },
  // The U District, Beacon Hill, the stadiums and the Chinatown-ID station used to be the
  // region's; AREA now reaches them and they are core venues above (see VENUES).
  // Kirkland's waterfront, at the west end of the street corridor highways.ts walks from I-405
  // exit 18 (NE 85th St, then Central Way): Marina Park, where Central Way meets Lake St.
  { name: 'Kirkland Marina Park', lon: -122.2082, lat: 47.6762 },
];
/** The drivable highway region, structurally the subset of highways.ts' RegRoad the router reads. */
export interface RegionRoad {
  name: string;
  kind: 'freeway' | 'ramp' | 'street';
  oneway: boolean;
  bridge: boolean;
  highway: string;
  pts: [number, number][];
  heights: number[];
  barricade: [boolean, boolean];
  joinCore: [boolean, boolean];
}
/** Typical speeds (m/s) the router costs hops by: a long trip takes the freeway the way a driver would. */
const FREEWAY_SPEED = 29; // ~65 mph, the posted limit on I-5 and I-90
const EXPRESS_SPEED = 27; // the reversible express lanes, one deck below the mainline
const RAMP_SPEED = 17; // ~38 mph through a ramp curve
const ARTERIAL_SPEED = 12; // ~27 mph, a signal every block
const STREET_SPEED = 9.5; // downtown grid: parked cars, people, one-way pairs
const PLACE_SNAP = 200;
/** Stub ends sit up to 260 m from their named place; a core venue's 200 m is too tight there. */
const REGION_PLACE_SNAP = 260;
/** One route node per this many metres of region road, plus every corner sharper than ~7°. */
const ROUTE_STEP = 8;
const CORNER = 0.12;
/** Junction keys are 0.1 m buckets of plan position; decks stacked closer than STACK_GAP stay apart. */
const PLAN_GRID = 10;
const STACK_GAP = 2.5;
/** A region end marked joinCore was snapped onto a core endpoint; connect them within this. */
const CORE_SNAP = 8;
/**
 * A pedestrian way OSM still gives lanes or a speed limit is a street closed to cars (Pike St's
 * block down to 1st Ave at the Market, Volunteer Park Road): the build draws it as a roadway and the
 * taxi drives it, so the graph takes it at this walking pace (m/s), so a route uses it to get off it
 * or where it saves more than half the way. A plaza or a promenade has neither tag.
 */
const CLOSED_SPEED = 4;
/**
 * A one-way road's dead end (a barricade where the map ends, a tunnel portal the taxi cannot enter)
 * is where it turns round: onto the nearest one-way road starting within TURN_REACH m in plan and
 * TURN_DY m in height, the other carriageway. Without it the carriageway leaving the map is a trap
 * and the one coming in has no way in: I-5 and SR 99 northbound from the south edge, I-405 south
 * from Kirkland, I-90 west from Mercer Island.
 */
const TURN_REACH = 100;
const TURN_DY = 8;
const key = (x: number, z: number) => `${x.toFixed(4)},${z.toFixed(4)}`;

/** Signs the OSM extract does not carry (see VENUES); lon/lat, not projected metres. */
const EXTRA_SIGNS: { text: string; lon: number; lat: number }[] = [
  { text: "ADA'S", lon: -122.3128, lat: 47.6226 },
  // Theo Chocolate's factory storefront on Phinney Ave N: no OSM shop node carries the name.
  { text: 'THEO', lon: -122.354073, lat: 47.651002 },
];

/**
 * The nearest OSM element carrying one of the place's names (name or alt_name). Nodes are
 * preferred over the area's centroid: a shop node is its door, and a cemetery's centroid is the
 * middle of the graves, hundreds of metres from any street a rider can stand on.
 */
function poiPoint(osm: OsmData, poi: PoiPlace): [number, number] | null {
  const names = new Set(poi.osm);
  const anchor = poi.near ? project(poi.near[0], poi.near[1]) : null;
  let best: [number, number] | null = null;
  let bestD = anchor ? 400 : Infinity;
  const consider = (p: [number, number]) => {
    if (!anchor) { best = p; bestD = 0; return; }
    const d = Math.hypot(p[0] - anchor[0], p[1] - anchor[1]);
    if (d < bestD) { bestD = d; best = p; }
  };
  for (const [id, tags] of osm.nodeTags) {
    if (!names.has(tags.name ?? '') && !names.has(tags.alt_name ?? '')) continue;
    const p = osm.nodes.get(id);
    if (p) consider(p);
  }
  if (best && !anchor) return best;
  for (const w of osm.ways) {
    if (!names.has(w.tags.name ?? '')) continue;
    const pts = w.nodes.map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p);
    if (!pts.length) continue;
    consider([pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length]);
  }
  return best;
}

/**
 * Storefront positions for the named shops: the host building's wall gets the wording. Resolved
 * from the same OSM nodes the places use, so a place and its sign can never drift apart.
 */
export function poiSigns(osm: OsmData): { text: string; x: number; z: number }[] {
  const signs: { text: string; x: number; z: number }[] = [];
  for (const poi of POI_PLACES) {
    if (!poi.sign) continue;
    const p = poiPoint(osm, poi);
    if (p) signs.push({ text: poi.sign, x: p[0], z: p[1] });
  }
  for (const s of EXTRA_SIGNS) {
    const [x, z] = project(s.lon, s.lat);
    signs.push({ text: s.text, x, z });
  }
  // The curated retail boards. One host building can carry at most two (city.ts caps them), so
  // a market arcade with several stalls does not turn into a wall of text.
  const seen = new Set(signs.map((s) => `${Math.round(s.x)},${Math.round(s.z)}`));
  for (const s of SHOP_SIGNS) {
    const p = poiPoint(osm, { name: s.text, osm: s.osm, near: s.near });
    if (!p) continue;
    const key = `${Math.round(p[0])},${Math.round(p[1])}`;
    if (seen.has(key)) continue;
    seen.add(key);
    signs.push({ text: s.text, x: p[0], z: p[1] });
  }
  return signs;
}

/** A core fare stop before it snaps to the street graph; a home must stand on its own `street`. */
export interface PlaceCandidate { name: string; x: number; z: number; street?: string }

/** Buildings people live in. */
const HOME_BUILDINGS = /^(house|detached|semidetached_house|terrace|apartments|residential)$/;
/** One home per HOME_CELL-metre square, so "take me home" reaches every neighbourhood. */
const HOME_CELL = 600;
/** A square is residential when OSM has at least this many addressed homes in it. */
const HOME_MIN = 8;
/** A home's stop is on its own addr:street, within this of the building. */
const HOME_SNAP = 80;
const COMPASS: [RegExp, string][] = [[/\bNortheast\b/g, 'NE'], [/\bNorthwest\b/g, 'NW'], [/\bSoutheast\b/g, 'SE'], [/\bSouthwest\b/g, 'SW']];

/**
 * Generated home addresses: in every residential square of the map, one real addressed house or
 * apartment building from OSM (addr:housenumber + addr:street), picked by a hash of its way id so
 * every build picks the same one. The rider calls it home, a friend's place or the afterparty;
 * the name is the street address ("1418 E Thomas St"), which lore.ts recognises as a home.
 */
export function homeAddresses(osm: OsmData): PlaceCandidate[] {
  const cells = new Map<string, { rank: number; home: PlaceCandidate }[]>();
  for (const w of osm.ways) {
    const t = w.tags;
    const number = t['addr:housenumber'];
    const street = t['addr:street'];
    if (!HOME_BUILDINGS.test(t.building ?? '') || !number || !street || !/^\d+[A-Z]?$/.test(number)) continue;
    const pts = w.nodes.map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p);
    if (!pts.length) continue;
    const x = pts.reduce((s, p) => s + p[0], 0) / pts.length;
    const z = pts.reduce((s, p) => s + p[1], 0) / pts.length;
    const key = `${Math.floor(x / HOME_CELL)},${Math.floor(z / HOME_CELL)}`;
    const short = signText(COMPASS.reduce((s, [re, sub]) => s.replace(re, sub), street));
    const entry = { rank: Math.imul(w.id, 2654435761) >>> 0, home: { name: `${number} ${short}`, x, z, street } };
    const list = cells.get(key);
    if (list) list.push(entry);
    else cells.set(key, [entry]);
  }
  const homes: PlaceCandidate[] = [];
  for (const [key, list] of cells) {
    if (list.length < HOME_MIN) continue;
    // A lattice square's build picks the homes of the squares whose centre it owns: a square reaches
    // HOME_CELL/2 = HALO_M past that centre, so the owner sees all of it.
    const [i, j] = key.split(',').map(Number);
    if (!owns((i + 0.5) * HOME_CELL, (j + 0.5) * HOME_CELL)) continue;
    homes.push(list.reduce((a, b) => (b.rank < a.rank ? b : a)).home);
  }
  return homes;
}

/**
 * Every core fare stop: OSM-named destinations, hand-geocoded venues, the shops and the
 * generated homes, keyed by the name riders see (the first source to claim a name keeps it).
 */
export function placeCandidates(osm: OsmData): PlaceCandidate[] {
  const candidates = new Map<string, PlaceCandidate>();
  const add = (name: string, [x, z]: [number, number]) => { if (!candidates.has(name)) candidates.set(name, { name, x, z }); };
  for (const [id, tags] of osm.nodeTags) {
    const name = DESTINATIONS.get(tags.name);
    if (name && osm.nodes.has(id)) add(name, osm.nodes.get(id)!);
  }
  for (const w of osm.ways) {
    const name = DESTINATIONS.get(w.tags.name);
    if (!name || candidates.has(name)) continue;
    const pts = w.nodes.map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p);
    if (pts.length) add(name, [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length]);
  }
  for (const v of VENUES) {
    const [x, z] = project(v.lon, v.lat);
    candidates.set(v.name, { name: v.name, x, z });
  }
  for (const poi of POI_PLACES) {
    const p = poiPoint(osm, poi);
    if (p) candidates.set(poi.name, { name: poi.name, x: p[0], z: p[1] });
    else console.log(`routing: no OSM element named ${poi.osm.join(' / ')} for ${poi.name}`);
  }
  for (const home of homeAddresses(osm)) if (!candidates.has(home.name)) candidates.set(home.name, home);
  return [...candidates.values()];
}

/** Node indices to keep along a region centreline: the ends, regular steps, and real corners. */
function routeStations(pts: [number, number][]): number[] {
  if (pts.length < 3) return pts.map((_, i) => i);
  const out = [0];
  let since = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    since += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    const [ax, az] = pts[i - 1];
    const [bx, bz] = pts[i + 1];
    const heading = Math.atan2(pts[i][0] - ax, pts[i][1] - az);
    const onward = Math.atan2(bx - pts[i][0], bz - pts[i][1]);
    const bend = Math.abs(Math.atan2(Math.sin(onward - heading), Math.cos(onward - heading)));
    if (since >= ROUTE_STEP || bend > CORNER) {
      out.push(i);
      since = 0;
    }
  }
  out.push(pts.length - 1);
  return out;
}

/**
 * Turn round at the one-way dead ends (TURN_REACH): a hop from each road end nothing leaves to the
 * nearest road start nothing enters, and to each such start from the nearest such end. Adds them to
 * `edges` and returns how many.
 */
export function turnarounds(nodes: readonly (readonly [number, number, number])[], edges: [number, number][]): number {
  const into = new Uint32Array(nodes.length), out = new Uint32Array(nodes.length);
  for (const [a, b] of edges) { out[a]++; into[b]++; }
  const ends: number[] = [], starts: number[] = [];
  for (let i = 0; i < nodes.length; i++) {
    if (into[i] && !out[i]) ends.push(i);
    else if (out[i] && !into[i]) starts.push(i);
  }
  const nearest = (from: number, pool: number[]) => {
    const p = nodes[from];
    let best = -1, d = TURN_REACH;
    for (const i of pool) {
      const q = nodes[i];
      const e = Math.hypot(q[0] - p[0], q[2] - p[2]);
      if (e < d && Math.abs(q[1] - p[1]) <= TURN_DY) { d = e; best = i; }
    }
    return best;
  };
  const hops = new Set<string>();
  for (const end of ends) { const start = nearest(end, starts); if (start >= 0) hops.add(`${end},${start}`); }
  for (const start of starts) { const end = nearest(start, ends); if (end >= 0) hops.add(`${end},${start}`); }
  for (const hop of hops) edges.push(hop.split(',').map(Number) as [number, number]);
  return hops.size;
}

/**
 * What of a route graph to keep, from `root` (the node nearest the spawn): every node a route
 * reaches from it or that reaches it, in that order (a carriageway coming in over a barricade, which
 * nothing enters, still routes the taxi on); `both` marks the nodes routes go both ways through,
 * where a place can stand (a fare that ends there goes on to the next).
 */
export function routeReach(count: number, edges: readonly (readonly [number, number])[], root: number): { kept: number[]; both: Uint8Array } {
  const ahead: number[][] = Array.from({ length: count }, () => []);
  const behind: number[][] = Array.from({ length: count }, () => []);
  for (const [a, b] of edges) { ahead[a].push(b); behind[b].push(a); }
  const walk = (hops: number[][]) => {
    const seen = new Uint8Array(count);
    const order = [root];
    seen[root] = 1;
    for (let i = 0; i < order.length; i++) for (const next of hops[order[i]]) if (!seen[next]) { seen[next] = 1; order.push(next); }
    return { seen, order };
  };
  const from = walk(ahead), to = walk(behind);
  return { kept: [...from.order, ...to.order.filter((n) => !from.seen[n])], both: from.seen.map((v, i) => v & to.seen[i]) };
}

/** Bucket (m) for the ramp-lane probe, and how close in height (m) a ramp's roadway is at a street's level. */
const LANE_BUCKET = 32;
const LANE_LEVEL = 2;

export function buildRoutes(roads: Road[], osm: OsmData, spawn: { x: number; z: number }, regionRoads: readonly RegionRoad[] = []) {
  const graph: Pick<GraphBuild, 'nodes' | 'edges'> = { nodes: [], edges: [] };
  const speed: number[] = [];
  const shared = new Map<number, number>();
  /**
   * Where the build cut a way into runs (spanCovers' and liftOverLower's decks between its ground
   * stretches), the ends that meet are one node, keyed by the way and the point as its OSM nodes
   * are by id. Apart, each run between two cuts was an island the graph dropped: I-5's express
   * lanes north of Denny Way, lifted over the Mercer St ramps, had no node for 320 m.
   */
  const cuts = new Map<string, number>();
  const pickupNodes = new Set<number>();
  const rampNodes = new Set<number>();
  /** Freeway and ramp centreline segments with their half widths and heights. */
  const laneSegs: { ax: number; az: number; ay: number; bx: number; bz: number; by: number; half: number }[] = [];
  /** The named streets through each pickup node, so a home can stand on its own street. */
  const nodeStreets = new Map<number, string[]>();
  const addNode = (x: number, y: number, z: number, typical: number) => {
    const id = graph.nodes.length;
    graph.nodes.push([x, y, z]);
    speed.push(typical);
    return id;
  };
  for (const road of roads) {
    const { tags } = road.way;
    const closed = tags.highway === 'pedestrian' && !!(tags.lanes || tags.maxspeed);
    if (road.rank < 1 || (tags.highway === 'pedestrian' && !closed)) continue;
    const cls = road.way.tags.highway ?? '';
    const freeway = /^(motorway|trunk)$/.test(cls);
    const ramp = /^(motorway_link|trunk_link)$/.test(cls);
    const express = /express/i.test(road.name);
    // A freeway or ramp tagged one-way is driven one way; the express lanes are reversible, and
    // surface one-ways stay open both ways because the arcade rules allow it.
    const directed = (freeway || ramp) && road.oneway && !express;
    const typical = closed ? CLOSED_SPEED : freeway ? (express ? EXPRESS_SPEED : FREEWAY_SPEED) : ramp ? RAMP_SPEED : road.rank >= 5 ? ARTERIAL_SPEED : STREET_SPEED;
    const originals = new Map<string, number>();
    for (const id of road.way.nodes) {
      const p = osm.nodes.get(id);
      if (p) originals.set(key(...p), id);
    }
    let previous = -1;
    // Every 4th station counted along the whole way (a square's run may start mid-way), so two
    // cells keep the same nodes where they meet; today's map has base 0.
    const { base } = alongStart(road, Infinity);
    for (let i = 0; i < road.pts.length; i++) {
      const [x, z] = road.pts[i];
      const osmId = originals.get(key(x, z));
      if (osmId === undefined && (i + base) % 4 !== 0 && i !== 0 && i !== road.pts.length - 1) continue;
      const cut = osmId === undefined && (i === 0 || i === road.pts.length - 1) ? `${road.way.id} ${key(x, z)}` : '';
      let id = osmId !== undefined ? shared.get(osmId) : cut ? cuts.get(cut) : undefined;
      // A cut's two ends are one node only where they meet in height too (0.5 m): apart, the road steps there.
      if (cut && id !== undefined && Math.abs(graph.nodes[id][1] - road.heights[i]) > 0.5) id = undefined;
      if (id === undefined) {
        id = addNode(x, road.heights[i], z, typical);
        if (osmId !== undefined) shared.set(osmId, id);
        else if (cut) cuts.set(cut, id);
      } else {
        speed[id] = Math.max(speed[id], typical);
      }
      // Riders never wait on a freeway or a bridge, and never on a ramp (nor where one meets the
      // street); a place's stop is on a street cars use.
      if (freeway || ramp) {
        rampNodes.add(id);
        if (i > 0) laneSegs.push({ ax: road.pts[i - 1][0], az: road.pts[i - 1][1], ay: road.heights[i - 1], bx: x, bz: z, by: road.heights[i], half: road.width / 2 });
      }
      else if (!road.bridge && !closed && road.name) {
        pickupNodes.add(id);
        const streets = nodeStreets.get(id);
        if (!streets) nodeStreets.set(id, [road.name]);
        else if (!streets.includes(road.name)) streets.push(road.name);
      }
      if (previous !== -1 && previous !== id) {
        graph.edges.push([previous, id]);
        if (!directed) graph.edges.push([id, previous]);
      }
      previous = id;
    }
  }
  for (const id of rampNodes) pickupNodes.delete(id);
  // Nor on a street where a ramp's roadway runs alongside it at its level (Convention Pl beside the
  // I-5 ramp at Freeway Park): the rider would stand in the ramp's lanes.
  const segGrid = new Map<string, typeof laneSegs>();
  for (const s of laneSegs) {
    for (let c = Math.floor((Math.min(s.ax, s.bx) - s.half) / LANE_BUCKET); c <= Math.floor((Math.max(s.ax, s.bx) + s.half) / LANE_BUCKET); c++) {
      for (let r = Math.floor((Math.min(s.az, s.bz) - s.half) / LANE_BUCKET); r <= Math.floor((Math.max(s.az, s.bz) + s.half) / LANE_BUCKET); r++) {
        const list = segGrid.get(`${c},${r}`);
        if (list) list.push(s);
        else segGrid.set(`${c},${r}`, [s]);
      }
    }
  }
  for (const id of pickupNodes) {
    const [x, y, z] = graph.nodes[id];
    for (const s of segGrid.get(`${Math.floor(x / LANE_BUCKET)},${Math.floor(z / LANE_BUCKET)}`) ?? []) {
      const vx = s.bx - s.ax, vz = s.bz - s.az;
      const t = Math.min(1, Math.max(0, ((x - s.ax) * vx + (z - s.az) * vz) / (vx * vx + vz * vz || 1)));
      if (Math.hypot(x - s.ax - vx * t, z - s.az - vz * t) < s.half && Math.abs(s.ay + (s.by - s.ay) * t - y) < LANE_LEVEL) {
        pickupNodes.delete(id);
        break;
      }
    }
  }
  const coreNodes = graph.nodes.length;
  // Region junctions are shared OSM nodes: same plan position, same deck. A lower deck of the
  // Ship Canal express lanes sits within STACK_GAP metres below the mainline, so height splits them.
  const plan = new Map<string, number[]>();
  const regionNode = (x: number, y: number, z: number, typical: number) => {
    const k = `${Math.round(x * PLAN_GRID)},${Math.round(z * PLAN_GRID)}`;
    const near = plan.get(k);
    if (near) {
      for (const id of near) {
        if (Math.abs(graph.nodes[id][1] - y) > STACK_GAP) continue;
        speed[id] = Math.max(speed[id], typical);
        return id;
      }
    }
    const id = addNode(x, y, z, typical);
    if (near) near.push(id);
    else plan.set(k, [id]);
    return id;
  };
  const ends: { node: number; joinCore: boolean; barricaded: boolean; street: string; x: number; z: number }[] = [];
  for (const road of regionRoads) {
    if (road.pts.length < 2) continue;
    const express = /express/i.test(road.name);
    const typical = road.kind === 'freeway' ? (express ? EXPRESS_SPEED : FREEWAY_SPEED) : road.kind === 'ramp' ? RAMP_SPEED : STREET_SPEED;
    // The express lanes are reversible, so gameplay takes them both ways; every other one-way
    // freeway or ramp is driven the way OSM tags it.
    const directed = road.kind !== 'street' && road.oneway && !express;
    const stations = routeStations(road.pts);
    let previous = -1;
    for (let s = 0; s < stations.length; s++) {
      const i = stations[s];
      const id = regionNode(road.pts[i][0], road.heights[i], road.pts[i][1], typical);
      if (previous !== -1 && previous !== id) {
        graph.edges.push([previous, id]);
        if (!directed) graph.edges.push([id, previous]);
      }
      previous = id;
      if (s === 0 || s === stations.length - 1) {
        const end = s === 0 ? 0 : 1;
        ends.push({
          node: id, joinCore: road.joinCore[end], barricaded: road.barricade[end],
          street: road.kind === 'street' ? road.name : '', x: road.pts[i][0], z: road.pts[i][1],
        });
      }
    }
  }
  // joinCore snapped each of these ends onto the core road endpoint it continues as. Connect the
  // two graphs there so a fare can leave downtown onto I-5 or I-90 and come back.
  let joined = 0;
  for (const end of ends) {
    if (!end.joinCore) continue;
    let best = -1;
    let distance = CORE_SNAP;
    for (let i = 0; i < coreNodes; i++) {
      const p = graph.nodes[i];
      const d = Math.hypot(p[0] - end.x, p[2] - end.z);
      if (d < distance) { distance = d; best = i; }
    }
    if (best < 0) continue;
    graph.edges.push([end.node, best], [best, end.node]);
    joined++;
  }
  // A piece of a joined map (a lattice square, or the core beside them) keeps every node: a street
  // that looks like an island from here (Ballard seen from a spawn on the Magnolia shore, I-5
  // southbound coming in over the core's north edge) joins through its neighbour, and
  // scripts/lib/join.ts turns at the dead ends and drops the real islands once the pieces are joined.
  const piece = !!OWNER || MAP_AREAS.length > 1;
  const turned = piece ? 0 : turnarounds(graph.nodes, graph.edges);
  let root = -1;
  for (let i = 0, nearest = Infinity; i < graph.nodes.length; i++) {
    const d = (graph.nodes[i][0] - spawn.x) ** 2 + (graph.nodes[i][2] - spawn.z) ** 2;
    if (d < nearest) { nearest = d; root = i; }
  }
  // Keep what a route reaches from the spawn or what reaches it, so nearest() never strands a fare on
  // an island; places stand only where routes go both ways (`both`).
  const { kept, both } = piece ? { kept: [...graph.nodes.keys()], both: null } : routeReach(graph.nodes.length, graph.edges, root);
  const remap = new Map<number, number>();
  const connectedNodes: [number, number, number][] = [];
  const connectedSpeed: number[] = [];
  for (const id of kept) { remap.set(id, connectedNodes.length); connectedNodes.push(graph.nodes[id]); connectedSpeed.push(speed[id]); }
  const connected: GraphBuild = { nodes: connectedNodes, edges: [], speed: connectedSpeed };
  for (const [a, b] of graph.edges) {
    const ra = remap.get(a), rb = remap.get(b);
    if (ra !== undefined && rb !== undefined) connected.edges.push([ra, rb]);
  }
  // A lattice square's build snaps only the places it owns (a home by its square, homeAddresses; any other
  // place by its own position); scripts/build-map.ts joins the cells' places after their graphs.
  const candidates = placeCandidates(osm).filter((c) => c.street !== undefined || owns(c.x, c.z));
  const places: { name: string; node: number }[] = [];
  const taken = new Set<number>();
  // Stub ends are the only spots out there a rider can stand: just inside a ROAD CLOSED barricade.
  const stubEnds: { node: number; x: number; z: number; street: string }[] = [];
  for (const end of ends) {
    const node = remap.get(end.node);
    if (node !== undefined && (!both || both[end.node]) && end.barricaded && end.street) stubEnds.push({ node, x: end.x, z: end.z, street: end.street });
  }
  /** The nearest untaken node of `pool` (pre-remap ids) within `reach` of (x, z) that routes go both ways through. */
  const nearestOf = (pool: Iterable<number>, x: number, z: number, reach: number, accept: (old: number) => boolean = () => true) => {
    let best = -1, distance = reach;
    for (const old of pool) {
      const id = remap.get(old);
      if (id === undefined || taken.has(id) || (both && !both[old]) || !accept(old)) continue;
      const p = connected.nodes[id];
      const d = Math.hypot(p[0] - x, p[2] - z);
      if (d < distance) { distance = d; best = id; }
    }
    return { node: best, distance };
  };
  for (const p of REGION_PLACES) {
    const [x, z] = project(p.lon, p.lat);
    let best: { node: number; x: number; z: number; street: string } | null = null;
    let distance = REGION_PLACE_SNAP;
    for (const end of stubEnds) {
      if (taken.has(end.node)) continue;
      const d = Math.hypot(end.x - x, end.z - z);
      if (d < distance) { distance = d; best = end; }
    }
    if (!best) { console.log(`routing: no barricaded stub within ${REGION_PLACE_SNAP} m of ${p.name}`); continue; }
    taken.add(best.node);
    places.push({ name: p.name, node: best.node });
    console.log(`routing: ${p.name} at the ${best.street} barricade (${distance.toFixed(0)} m from its address)`);
  }
  let homes = 0, homeless = 0;
  for (const c of candidates) {
    // A home stands on its own street; anything else at the nearest named-street node that is
    // not already some other place's stop.
    const at = c.street
      ? nearestOf(pickupNodes, c.x, c.z, HOME_SNAP, (old) => !!nodeStreets.get(old)?.includes(c.street!))
      : nearestOf(pickupNodes, c.x, c.z, PLACE_SNAP);
    if (at.node < 0) {
      if (c.street) homeless++;
      else console.log(`routing: no street within ${PLACE_SNAP} m of ${c.name}`);
      continue;
    }
    if (c.street) homes++;
    taken.add(at.node);
    places.push({ name: c.name, node: at.node });
  }
  console.log(`routing: ${homes} home addresses on their own streets (${homeless} with no drivable frontage within ${HOME_SNAP} m skipped)`);
  // A square's places are a share of the joined map's (scripts/build-map.ts joinGraphs): an
  // industrial cell (Harbor Island and the West Seattle Bridge) owns one home or none.
  if (!OWNER && places.length < 2) throw new Error('Fares need at least two reachable mapped places');
  const regionReached = kept.filter((id) => id >= coreNodes).length;
  console.log(
    `routing: ${connected.nodes.length} nodes, ${connected.edges.length} edges, ${places.length} reachable places; ` +
      `${regionRoads.length} region roads, ${joined}/${ends.filter((e) => e.joinCore).length} core joins, ${turned} dead-end turnarounds, ` +
      `${stubEnds.length} stub ends, ${regionReached} region nodes reached`,
  );
  if (regionRoads.length && !regionReached) console.log('routing: WARNING the region did not join the core graph');
  return { graph: connected, places };
}
