# Storefront coverage

Which clusters of named businesses have a storefront zone, measured 2026-12-06 against the OSM data the
builds read: `data/cache/osm.json` for the live map (AREA in `scripts/area.ts`) and the metro OSM
extract (`data/cache/areas/metro.osm.pbf`) for the 15 lattice squares first planned to join it (`CELL_GROUPS`
in `scripts/area.ts`, lattice in `scripts/lib/lattice.ts`). A business is what the build counts (`isBusiness` in
`scripts/lib/storefronts.ts`: named shops, offices, crafts, food and drink, services). Clusters are
density-based (a business with 4 others within 70 m starts or extends one). Food/drink counts
restaurant, bar, cafe, pub, fast food, ice cream, biergarten, nightclub and food court.

Live map: 3788 businesses, 2270 inside a zone box (60%) before the gap zones below.

## Live map: zoned clusters

| Area | Approx box (S, W – N, E) | Businesses | Food/drink | Covered |
|---|---|---|---|---|
| Downtown, Pioneer Square, ID, Market, Belltown, SLU (one contiguous cluster) | 47.6010, -122.3511 – 47.6244, -122.3307 | 1050 | 484 | 737 (downtown-pioneer-id, market-belltown, lqa-slu-eastlake); gaps below |
| Pike/Pine and Broadway | 47.6116, -122.3292 – 47.6256, -122.3112 | 498 | 263 | 497 (pike-pine) |
| The Ave (University Way NE) | 47.6570, -122.3154 – 47.6660, -122.3118 | 165 | 100 | 154 (ave-wallingford-fremont) |
| Wallingford, N 45th St | 47.6598, -122.3429 – 47.6627, -122.3231 | 155 | 62 | 144 (ave-wallingford-fremont) |
| Fremont core | 47.6489, -122.3574 – 47.6531, -122.3463 | 133 | 62 | 124 (ave-wallingford-fremont) |
| Lower Queen Anne (Uptown) | 47.6229, -122.3569 – 47.6256, -122.3532 | 66 | 33 | 64 (lqa-slu-eastlake) |
| 15th Ave E | 47.6187, -122.3133 – 47.6244, -122.3121 | 64 | 24 | 64 (east-cd-lakeside, pike-pine) |
| Stone Way N at N 34th–36th | 47.6485, -122.3445 – 47.6523, -122.3416 | 43 | 21 | 36 (ave-wallingford-fremont) |
| Madison Valley | 47.6224, -122.2981 – 47.6249, -122.2941 | 38 | 11 | 38 (east-cd-lakeside) |
| E Union St, Central District | 47.6117, -122.3061 – 47.6133, -122.3004 | 37 | 16 | 37 (east-cd-lakeside) |
| Madrona, 34th Ave | 47.6118, -122.2902 – 47.6139, -122.2888 | 36 | 12 | 31 (east-cd-lakeside) |
| Eastlake Ave E | 47.6381, -122.3261 – 47.6402, -122.3255 | 18 | 10 | 18 (lqa-slu-eastlake) |
| E Cherry St | 47.6078, -122.2995 – 47.6082, -122.2944 | 17 | 11 | 17 (east-cd-lakeside) |
| Leschi | 47.6018, -122.2857 – 47.6030, -122.2843 | 10 | 3 | 10 (east-cd-lakeside) |

## Live map: gaps

Clusters of businesses outside every zone box (5 or more). Bold rows are the gap zones being filled, in
order of size.

| Area | Approx box (S, W – N, E) | Businesses | Food/drink | Covered |
|---|---|---|---|---|
| **Downtown west: 1st–4th Ave, Yesler Way to Pike St (SAM, Metropolitan Grill, Target, Japonessa)** | 47.6022, -122.3414 – 47.6137, -122.3315 | 199 | 73 | no |
| **University Village** | 47.6614, -122.3004 – 47.6646, -122.2959 | 134 | 30 | no |
| **Denny Triangle south: 6th–7th Ave, Pine St, Olive Way (Palace Kitchen, Jazz Alley)** | 47.6120, -122.3407 – 47.6149, -122.3308 | 61 | 33 | no |
| **Upper Queen Anne: Queen Anne Ave N, W Galer to W McGraw St (AREA's half of the strip)** | 47.6320, -122.3570 – 47.6397, -122.3559 | 38 | 10 | no (west half in cell 3,3) |
| **Madison Park, E Madison St at 42nd Ave E** | 47.6336, -122.2809 – 47.6360, -122.2780 | 31 | 8 | no |
| **Waterfront piers, Alaskan Way (Ivar's, Ye Olde Curiosity Shop)** | 47.6040, -122.3422 – 47.6063, -122.3389 | 28 | 17 | no |
| **Stone Way N 3600–4500 (between the Fremont/Stone Way and N 45th boxes)** | 47.6528, -122.3445 – 47.6593, -122.3419 | 38 | 9 | no |
| Seattle Center interior, Harrison St (Chihuly bar, Children's Museum) | 47.6205, -122.3512 – 47.6218, -122.3491 | 23 | 15 | no (lqa-slu-eastlake leaves the Center's interior to hand-built landmarks) |
| **University Way NE, Roosevelt Way NE and Brooklyn Ave NE north of NE 47th St (to AREA's north edge)** | 47.6630, -122.3180 – 47.6678, -122.3128 | 55 | 24 | no |
| **Upper Fremont: Fremont Ave N, N 43rd–46th St** | 47.6585, -122.3505 – 47.6624, -122.3496 | 35 | 10 | no |
| **First Hill: Madison St, Boren Ave, James St, 8th–9th Ave** | 47.6053, -122.3293 – 47.6105, -122.3224 | 46 | 22 | no |
| **Laurelhurst: NE 45th St at 38th Ave NE** | 47.6608, -122.2906 – 47.6616, -122.2874 | 20 | 8 | no |
| **Downtown east: Pike/Union St at 7th–8th Ave (ACT Theatre, the convention center)** | 47.6097, -122.3327 – 47.6122, -122.3317 | 18 | 9 | no |
| **Downtown: 5th Ave, Marion to Columbia St** | 47.6041, -122.3321 – 47.6068, -122.3295 | 22 | 15 | no |
| **Western Ave north of Pike St (Cutters, Pike & Western)** | 47.6104, -122.3462 – 47.6122, -122.3432 | 15 | 10 | no |
| **Seattle U: 12th Ave and E Jefferson St** | 47.6060, -122.3166 – 47.6099, -122.3131 | 28 | 17 | no |
| **Union Bay Place NE (U Village east)** | 47.6614, -122.2936 – 47.6624, -122.2923 | 15 | 1 | no |
| **Uptown east: 4th–5th Ave N at Denny Way and Broad St** | 47.6176, -122.3497 – 47.6199, -122.3441 | 28 | 12 | no |
| **Denny Triangle: Howell St, Minor Ave, Stewart St, Terry Ave** | 47.6156, -122.3362 – 47.6177, -122.3298 | 32 | 18 | no |
| **19th Ave E, Capitol Hill** | 47.6234, -122.3075 – 47.6270, -122.3067 | 19 | 8 | no |
| **Roanoke: 10th Ave E at E Miller St** | 47.6412, -122.3205 – 47.6417, -122.3197 | 13 | 5 | no |
| **Cascade: Yale Ave N, Thomas to Republican St** | 47.6199, -122.3320 – 47.6237, -122.3294 | 22 | 8 | no |
| **Ravenna: 25th Ave NE, NE 50th to 57th St** | 47.6642, -122.3019 – 47.6678, -122.3002 | 22 | 6 | no |
| **NE 45th St at 7th–8th Ave NE (between the Wallingford and Ave boxes)** | 47.6612, -122.3254 – 47.6615, -122.3231 | 11 | 5 | no |
| **E Madison St at 19th–22nd Ave (Bequest, the BottleNeck)** | 47.6181, -122.3044 – 47.6201, -122.3015 | 16 | 8 | no |
| **Montlake: 24th Ave E** | 47.6394, -122.3024 – 47.6405, -122.3016 | 10 | 3 | no |
| **Westlake/Dexter: 5th Ave N, Taylor Ave N, Dexter Ave N** | 47.6257, -122.3477 – 47.6339, -122.3412 | 30 | 16 | no |
| Smaller knots (under 10: Summit Ave E, Broadway at Madison, UW HUB, Sunnyside Ave N, gas-station corners) | | ~60 | ~25 | no |

About 1518 live businesses sit outside every zone box; some 470 of them are scattered (offices in towers,
single shops on residential streets) rather than in a cluster.

## Lattice squares (`CELL_GROUPS` in `scripts/area.ts`)

No zone file covers any of these 15 squares yet. Square bounds (S, W – N, E):

| Square | Bounds |
|---|---|
| d1_2 | 47.6533, -122.4138 – 47.6713, -122.3871 |
| d2_2 | 47.6533, -122.3871 – 47.6713, -122.3604 |
| d3_2 | 47.6533, -122.3604 – 47.6713, -122.3338 |
| d2_3 | 47.6353, -122.3871 – 47.6533, -122.3604 |
| d3_3 | 47.6353, -122.3604 – 47.6533, -122.3338 |
| d3_0 | 47.6892, -122.3604 – 47.7072, -122.3338 |
| d4_0 | 47.6892, -122.3338 – 47.7072, -122.3071 |
| d3_1 | 47.6713, -122.3604 – 47.6892, -122.3338 |
| d4_1 | 47.6713, -122.3338 – 47.6892, -122.3071 |
| d4_2 | 47.6533, -122.3338 – 47.6713, -122.3071 |
| d2_7 | 47.5633, -122.3871 – 47.5813, -122.3604 |
| d3_7 | 47.5633, -122.3604 – 47.5813, -122.3338 |
| d4_7 | 47.5633, -122.3338 – 47.5813, -122.3071 |
| d2_8 | 47.5454, -122.3871 – 47.5633, -122.3604 |
| d2_9 | 47.5274, -122.3871 – 47.5454, -122.3604 |

| Area | Squares | Approx box (S, W – N, E) | Businesses | Food/drink | Covered |
|---|---|---|---|---|---|
| Ballard core: NW Market St, Ballard Ave NW, 22nd Ave NW | d2_2, d1_2 | 47.6652, -122.3959 – 47.6710, -122.3805 | 240 | 92 | no |
| West Seattle Junction: California Ave SW, SW Alaska St | d2_8, d2_7 | 47.5579, -122.3871 – 47.5670, -122.3832 | 154 | 45 | no |
| Greenwood: Greenwood Ave N, N 85th St | d3_0, d3_1 | 47.6881, -122.3603 – 47.6923, -122.3536 | 112 | 36 | no |
| Roosevelt: Roosevelt Way NE, NE 65th St | d4_1 | 47.6719, -122.3199 – 47.6771, -122.3146 | 82 | 27 | no |
| Upper Queen Anne: Queen Anne Ave N, W Boston St (cell half of the strip) | d3_3 | 47.6339, -122.3580 – 47.6397, -122.3559 | 54 | 15 | no |
| Phinney Ridge: Greenwood Ave N, N 67th–80th St | d3_1 | 47.6779, -122.3561 – 47.6854, -122.3550 | 72 | 23 | no |
| Green Lake east: Woodlawn Ave NE, E Green Lake Way N | d4_1 | 47.6779, -122.3279 – 47.6815, -122.3231 | 67 | 21 | no |
| Aurora Ave N, N 80th–85th St | d3_1 | 47.6817, -122.3451 – 47.6889, -122.3420 | 56 | 9 | no |
| Ballard: NW Market St at 15th–17th Ave NW | d2_2 | 47.6673, -122.3800 – 47.6712, -122.3757 | 54 | 14 | no |
| Aurora Ave N at N Northgate Way | d3_0 | 47.7008, -122.3452 – 47.7049, -122.3429 | 52 | 10 | no |
| University Way NE north of AREA (NE 52nd–55th St) | d4_2 | 47.6680, -122.3135 – 47.6709, -122.3128 | 24 | 6 | no |
| Ballard brewery district: NW 54th St, 14th–15th Ave NW | d2_2 | 47.6652, -122.3774 – 47.6683, -122.3710 | 42 | 14 | no |
| Ballard: NW 46th St, Shilshole Ave NW | d2_2 | 47.6611, -122.3776 – 47.6633, -122.3728 | 41 | 6 | no |
| Ballard: Ballard Ave NW south end, NW Leary Way | d2_2 | 47.6628, -122.3818 – 47.6650, -122.3767 | 39 | 12 | no |
| Maple Leaf: Lake City Way NE, NE 80th St | d4_1 | 47.6854, -122.3154 – 47.6881, -122.3108 | 37 | 15 | no |
| Ballard: NW Leary Way at NW 49th St | d2_2 | 47.6624, -122.3718 – 47.6653, -122.3675 | 28 | 4 | no |
| SoDo: 1st Ave S at S Horton St | d3_7, d4_7 | 47.5739, -122.3349 – 47.5780, -122.3336 | 27 | 5 | no |
| Admiral Junction: California Ave SW, SW Admiral Way | d2_7 | 47.5804, -122.3868 – 47.5811, -122.3841 | 22 | 5 | no |
| SoDo: 4th Ave S | d4_7 | 47.5753, -122.3298 – 47.5783, -122.3272 | 22 | 6 | no |
| Ballard: Leary Way NW at NW 45th St | d2_2 | 47.6609, -122.3692 – 47.6628, -122.3660 | 21 | 4 | no |
| Greenwood Ave N at N 105th St, Holman Rd N | d3_0 | 47.7033, -122.3565 – 47.7050, -122.3542 | 21 | 8 | no |
| Tangletown: N 55th–56th St, Meridian Ave N | d4_2, d3_2 | 47.6683, -122.3339 – 47.6693, -122.3314 | 20 | 11 | no |
| Phinney Ave N at N 65th St | d3_1 | 47.6720, -122.3546 – 47.6742, -122.3540 | 19 | 9 | no |
| 5th Ave NE at NE 80th–85th St | d4_0, d4_1 | 47.6889, -122.3232 – 47.6907, -122.3227 | 19 | 3 | no |
| Northgate: NE Thornton Place | d4_0 | 47.7019, -122.3256 – 47.7030, -122.3242 | 18 | 7 | no |
| Green Lake north: E Green Lake Dr N | d3_1 | 47.6855, -122.3388 – 47.6861, -122.3360 | 15 | 7 | no |
| Upper Queen Anne west: W McGraw St at 6th–7th Ave W | d2_3 | 47.6395, -122.3661 – 47.6398, -122.3645 | 15 | 2 | no |
| Greenwood Ave N at N 82nd St | d3_1 | 47.6861, -122.3557 – 47.6875, -122.3549 | 15 | 4 | no |
| Fishermen's Terminal: W Nickerson St | d2_2 | 47.6548, -122.3812 – 47.6557, -122.3794 | 13 | 4 | no |
| Avalon: SW Avalon Way, Fauntleroy Way SW | d2_7 | 47.5636, -122.3778 – 47.5654, -122.3757 | 13 | 5 | no |
| Roosevelt Way NE 13, Maple Leaf (NE 88th–92nd St) | d4_0 | 47.6921, -122.3180 – 47.6943, -122.3173 | 13 | 3 | no |
| Nickerson St at Queen Anne Ave N | d3_3 | 47.6489, -122.3581 – 47.6498, -122.3564 | 12 | 4 | no |
| SoDo: 1st Ave S at S Lucile St (Schooner, Full Pull) | d3_7 | 47.5676, -122.3355 – 47.5680, -122.3347 | 12 | 2 | no |
| Fauntleroy Way SW at 37th–38th Ave SW | d2_8, d2_7 | 47.5621, -122.3803 – 47.5634, -122.3781 | 12 | 2 | no |
| Fauntleroy Way SW at SW Alaska St (Starbird, Orangetheory) | d2_8 | 47.5590, -122.3820 – 47.5609, -122.3816 | 12 | 1 | no |
| Magnolia: W Government Way | d1_2 | 47.6599, -122.3986 – 47.6609, -122.3977 | 12 | 2 | no |
| N 85th St at Evanston Ave N | d3_0 | 47.6904, -122.3528 – 47.6912, -122.3505 | 12 | 1 | no |
| Leary Way NW at 8th Ave NW | d2_2 | 47.6595, -122.3667 – 47.6606, -122.3655 | 11 | 4 | no |
| Airport Way S at S Horton St | d4_7 | 47.5743, -122.3212 – 47.5766, -122.3205 | 11 | 1 | no |
| Roosevelt Way NE, NE 55th–58th St | d4_2 | 47.6684, -122.3178 – 47.6703, -122.3170 | 11 | 2 | no |
| Aurora Ave N at N 97th St | d3_0 | 47.6983, -122.3452 – 47.7003, -122.3430 | 11 | 2 | no |
| Interbay: W Armory Way, 15th Ave W | d2_3 | 47.6388, -122.3776 – 47.6404, -122.3765 | 11 | 0 | no |
| Ravenna: NE 65th St at Latona Ave NE | d4_1 | 47.6756, -122.3256 – 47.6760, -122.3253 | 10 | 5 | no |
| Ravenna: NE 65th St at 15th Ave NE | d4_1 | 47.6757, -122.3136 – 47.6760, -122.3110 | 10 | 4 | no |
| Magnolia: Thorndyke Ave W | d2_3 | 47.6452, -122.3831 – 47.6454, -122.3824 | 10 | 4 | no |
| Morgan Junction and 35th Ave SW (scattered) | d2_9 | 47.5274, -122.3871 – 47.5454, -122.3604 | ~40 | ~10 | no |

The squares hold 2269 businesses in all.
