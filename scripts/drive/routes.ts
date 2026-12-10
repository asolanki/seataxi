/**
 * The drive regression suite's routes: every bridge, freeway and ramp a road fix has been checked
 * against. Each is waypoints [x, y | null, z] in map metres (+x east, +z south), resolved on the
 * loaded map's own route graph (scripts/drive/page.ts plan), so a rebuilt map is driven along its
 * own surface. A height picks a deck where decks stack (Ship Canal Bridge, the express lanes).
 */
import type { RouteSpec } from './page';

export const ROUTES: Record<string, RouteSpec> = {
  // I-5 through downtown, under Freeway Park, and the reversible express lanes beside it.
  i5_SB: { wps: [[858, null, -5900], [851, 61, -4391], [892, 47, 1510], [1045, null, 3400]] },
  i5_NB: { wps: [[1037, 31, 1996], [851, 61, -4391], [858, null, -5900]] },
  i5_express_N: { wps: [[345, null, 745], [387, null, -588]] },
  i5_express_S: { wps: [[387, null, -588], [345, null, 745]] },
  // Ship Canal Bridge: the upper deck (I-5) both ways, the lower deck (express lanes).
  shipcanal_upper_N: { wps: [[849, 43, -3829], [851, 61, -4391], [855, 52, -4811]] },
  shipcanal_upper_S: { wps: [[837, 51, -4811], [832, 61, -4391], [823, null, -3890]] },
  shipcanal_lower_N: { wps: [[838, 44, -4044], [843, 54, -4461], [846, 48, -4710]] },
  shipcanal_lower_S: { wps: [[846, 48, -4710], [843, 54, -4461], [838, 44, -4044]] },
  // Aurora Avenue and its bridge.
  aurora_N: { wps: [[-760, null, -1100], [-1013, null, -3800], [-1000, null, -5600]] },
  aurora_S: { wps: [[-1000, null, -5600], [-1013, null, -3800], [-760, null, -1100]] },
  // The bascule bridges and NE 45th's viaduct.
  fremont_N: { wps: [[-1149, null, -3620], [-1200, null, -4060], [-1210, null, -4240]], cap: 20 },
  fremont_S: { wps: [[-1210, null, -4240], [-1200, null, -4060], [-1149, null, -3620]], cap: 20 },
  university_N: { wps: [[1060, null, -3900], [1200, null, -4850]] },
  university_S: { wps: [[1200, null, -4850], [1060, null, -3900]] },
  montlake_N: { wps: [[2210, null, -3640], [2290, null, -4300]] },
  montlake_S: { wps: [[2290, null, -4300], [2210, null, -3640]] },
  ne45_E: { wps: [[1945, null, -5387], [2180, null, -5383], [2657, null, -5368]] },
  ne45_W: { wps: [[2657, null, -5368], [2180, null, -5383], [1945, null, -5387]] },
  // SR 520 over Portage Bay to the Montlake lid and on to the floating bridge.
  sr520_EB: { wps: [[1300, null, -3345], [1960, null, -3428], [3640, null, -3531]] },
  sr520_WB: { wps: [[3640, null, -3548], [1960, null, -3440], [1300, null, -3352]] },
  // Capitol Hill to Kirkland over the Evergreen Point floating bridge and I-405, and back.
  caphill_kirkland: { wps: [[1053, null, -1379], [10439, null, -7450]] },
  kirkland_caphill: { wps: [[10439, null, -7450], [1053, null, -1379]] },
  // Pine Street and Boren Avenue: both streets, and the turns between them.
  pine_E: { wps: [[97, 46.9, -61], [296, null, -184], [439, null, -270]], cap: 25 },
  boren_S: { wps: [[175, null, -376], [296, null, -184], [431, null, 35]], cap: 25 },
  boren_N: { wps: [[431, null, 35], [296, null, -184], [175, null, -376]], cap: 25 },
  pine_E_boren_N: { wps: [[234, null, -146], [296, null, -184], [255, null, -250]], cap: 25 },
  pine_W_boren_N: { wps: [[356, null, -223], [296, null, -184], [255, null, -250]], cap: 25 },
  // Over I-5: 8th Avenue, Pike Street, Madison Street's crest.
  eighth_over_i5_N: { wps: [[200, 58, 220], [262, 69, 327], [405, 79.1, 555]], cap: 15 },
  // The route graph does not link Pike Street's bridge over I-5 (296,-34 to 203,24): driven straight.
  pike_over_i5_W: { wps: [[444, null, -124], [296, 59, -34], [203, 52.5, 24], [150, null, 57]], straight: [2], cap: 15 },
  pike_over_i5_E: { wps: [[150, null, 57], [203, 52.5, 24], [296, 59, -34], [444, null, -124]], straight: [2], cap: 15 },
  madison_E: { wps: [[228, 68.8, 643], [948, 102.8, 197]], cap: 20 },
  madison_W: { wps: [[948, 102.8, 197], [-21, 34.7, 797]], cap: 20 },
  // I-90 through the Mount Baker tunnel and over the floating bridge.
  i90_EB: { wps: [[1200, null, 2030], [5596, 8, 2609]], cap: 25 },
  i90_WB: { wps: [[5602, 8, 2561], [1200, null, 2030]], cap: 25 },
  i90_WB_4th: { wps: [[2200, null, 2471], [352, null, 2065]] },
  // I-90 eastbound and westbound west of the tunnel at the centreline and off it: 2 m and 3.5 m
  // left, 3 m right of the planned line (the carriageway's edge barriers and the median wall).
  i90_EB_centre: { wps: [[1081, null, 2081], [1440, null, 2020]], cap: 25 },
  i90_EB_left2: { wps: [[1081, null, 2081], [1440, null, 2020]], cap: 25, offset: -2 },
  i90_EB_left3_5: { wps: [[1081, null, 2081], [1440, null, 2020]], cap: 25, offset: -3.5 },
  i90_EB_right3: { wps: [[1081, null, 2081], [1440, null, 2020]], cap: 25, offset: 3 },
  i90_WB_centre: { wps: [[1440, null, 2010], [1081, null, 2071]], cap: 25 },
  i90_WB_left2: { wps: [[1440, null, 2010], [1081, null, 2071]], cap: 25, offset: -2 },
  i90_WB_left3_5: { wps: [[1440, null, 2010], [1081, null, 2071]], cap: 25, offset: -3.5 },
  i90_WB_right3: { wps: [[1440, null, 2010], [1081, null, 2071]], cap: 25, offset: 3 },
  // SoDo: Edgar Martinez Drive onto I-90, Royal Brougham Way both ways, I-5 south to Lander.
  edgar_martinez_EB: { wps: [[150, null, 2504], [355, null, 2503], [2200, null, 2531]] },
  royal_brougham_E: { wps: [[-110, null, 2266], [800, null, 2240]] },
  royal_brougham_W: { wps: [[800, null, 2240], [-110, null, 2266]] },
  i5_to_lander: { wps: [[892, 47, 1510], [537, 6, 3669]] },
  // The north group (scripts/area.ts CELL_GROUPS.north) across its joins: the core's tile line at
  // z -6000 and x -1500, the column it takes west of Fremont at z -4500, and the squares' own lines
  // (z -6500 and -8500, x 0).
  north_aurora_N: { wps: [[-1000, null, -5600], [-821, null, -8629]] },
  north_aurora_S: { wps: [[-821, null, -8629], [-1000, null, -5600]] },
  north_i5_N: { wps: [[858, null, -5900], [836, null, -8640]] },
  north_i5_S: { wps: [[836, null, -8640], [858, null, -5900]] },
  north_roosevelt_N: { wps: [[1225, null, -5832], [1211, null, -7028]] },
  north_n50th_W: { wps: [[-1100, null, -5810], [-1900, null, -5810]] },
  north_n50th_E: { wps: [[-1900, null, -5810], [-1100, null, -5810]] },
  north_phinney_N: { wps: [[-1553, null, -4400], [-1616, null, -8600]] },
  north_n85th_E: { wps: [[-821, null, -8629], [836, null, -8640]] },
  north_n85th_W: { wps: [[836, null, -8640], [-821, null, -8629]] },
  // The Ballard group (scripts/area.ts CELL_GROUPS.ballard) across its joins: the Ballard Bridge
  // over the z -4500 line (15th Ave W under W Dravus St's bridge on the way), Market St and Leary Way
  // into the north group's column (x -2000) and the core (x -1500), Nickerson St along the canal,
  // NW 65th and 85th St across x -4000 and -2000, 15th Ave NW across z -6500 and -8500, Seaview Ave
  // to Golden Gardens across z -6500, and W Dravus St over 15th Ave W both ways.
  ballard_bridge_N: { wps: [[-3189, null, -3800], [-3185, null, -6100]] },
  ballard_bridge_S: { wps: [[-3185, null, -6100], [-3189, null, -3800]] },
  dravus_E: { wps: [[-3550, null, -3966], [-2950, null, -3966]] },
  dravus_W: { wps: [[-2950, null, -3966], [-3550, null, -3966]] },
  ballard_market_E: { wps: [[-4392, null, -6211], [-1700, null, -5533]] },
  ballard_market_W: { wps: [[-1700, null, -5533], [-4392, null, -6211]] },
  ballard_leary_E: { wps: [[-3197, null, -5657], [-1925, null, -4525]] },
  ballard_nickerson_E: { wps: [[-3015, null, -4741], [-1500, null, -3910]] },
  ballard_65th_E: { wps: [[-5229, null, -7008], [-1381, null, -7037]] },
  ballard_85th_E: { wps: [[-4500, null, -8652], [-821, null, -8629]] },
  ballard_85th_W: { wps: [[-821, null, -8629], [-4500, null, -8652]] },
  ballard_15th_N: { wps: [[-3185, null, -5700], [-3200, null, -9000]] },
  ballard_seaview_N: { wps: [[-5270, null, -6289], [-5119, null, -8655]] },
  // The West Seattle group (scripts/area.ts CELL_GROUPS.westSeattle) across its joins, each route
  // starting and ending on the street it names: the high bridge from I-5 southbound in the core
  // (where i5_to_lander starts; over the core's z 3500 line) to Fauntleroy Way SW and back to I-5
  // northbound where i5_NB starts, the low Spokane St bridge west from the East Duwamish Waterway bridge, Harbor Ave SW round Duwamish Head onto
  // Alki Ave SW (across z 3500), Delridge Way SW south across z 5500, Admiral Way across x -4000,
  // California Ave SW through the Junction across z 3500 and 5500, SW Alaska St across x -4000 and -2000,
  // and I-5 southbound across z 3500 beside the deck edge where the core's ground and d4_7's meet 0.77 m apart.
  ws_bridge_W: { wps: [[875, 45, 1530], [450, 15.3, 4575], [-3022, null, 5164]] },
  ws_bridge_E: { wps: [[-3083, null, 5244], [450, 14.8, 4587], [1037, 31, 1996]] },
  ws_spokane_W: { wps: [[-870, null, 4594], [-2400, null, 4575]] },
  ws_harbor_alki: { wps: [[-2779, null, 4430], [-3739, null, 2108], [-5600, null, 3651]] },
  ws_delridge_S: { wps: [[-2030, null, 4622], [-2193, null, 7000]] },
  ws_admiral_W: { wps: [[-2850, null, 4545], [-5200, null, 3930]] },
  ws_california_S: { wps: [[-3963, null, 3700], [-3990, null, 6500]] },
  ws_alaska_E: { wps: [[-4600, null, 5741], [-2190, null, 5750]] },
  ws_i5_S: { wps: [[1045, null, 3400], [1055, null, 3948]] },
};
