/**
 * SeaTaxi's world. SeaTaxi is sold as fully autonomous; it is actually you, a human contractor
 * paid per clip of training data to teach the model that will replace you. Riders don't know (or
 * pretend not to).
 *
 * A shift happens at one time slot (Monday commute, Saturday tourists, Friday night on Capitol
 * Hill, Sunday game night, Thursday sunset). The slot decides who requests rides, from where, to
 * where, and who is out on the sidewalks; dispatch chatters at you the whole time.
 */
import type { Look } from './portraits';


export type SlotId = 'mon' | 'sat' | 'fri' | 'sun' | 'thu';

export interface Slot {
  id: SlotId;
  /** Day shown on the status clock. */
  day: string;
  /** Minutes after midnight when the shift starts; the clock runs a game minute per real second. */
  start: number;
  headline: string;
  /** 0..1: blue-hour lighting and the night crowd. */
  night: number;
  /**
   * Clock minute the sun sets, on a shift that drives through it: the light follows the clock
   * (golden hour, sunset, dusk, night; `daylight` in sky.ts) instead of `night`, and the daily
   * shift draws a dry day for it.
   */
  sunset?: number;
  /** Street life kept around the taxi (see StreetLife). */
  crowd: { pedestrians: number; scooters: number; cyclists: number; robots: number };
  /** Vehicles kept around the taxi (see Traffic): who's on the road at this hour. */
  traffic: { sedan: number; delivery: number; wayfare: number; subaru: number; shuttle: number; bus: number; gig: number };
  ticker: string[];
}

export const SLOTS: Slot[] = [
  {
    id: 'mon', day: 'MON', start: 8 * 60 + 41, night: 0,
    headline: 'Monday, 8:41 AM. Return-to-office day. Mercer is a parking lot and Link is single-tracking.',
    crowd: { pedestrians: 90, scooters: 14, cyclists: 10, robots: 8 },
    // Monday commute: tech shuttles, buses, and delivery vans double-parked on every block.
    traffic: { sedan: 45, delivery: 14, wayfare: 6, subaru: 8, shuttle: 6, bus: 5, gig: 5 },
    ticker: [
      'Mercer Mess: 47 minutes from I-5 to Westlake Ave. Walking: 9.',
      'Badge-swipe deadline at Day 1: 9:00 AM. Badge-swipe deadline at your dignity: passed.',
      'Link light rail is single-tracking between Capitol Hill and Westlake. Again.',
      'Return-to-office compliance: 94%. Traffic on Denny: also 94%.',
      'Empty SeaTaxis circling South Lake Union to avoid parking fees: 1,214. That is efficiency.',
      'Return-to-office day: 40,000 commuters walk past people who never had an office to return to.',
      'Sweep crews start at 6 AM so the commute looks clean by 8. The people are not removed, only rescheduled.',
      'Dick\'s Drive-In pays its crew top wages, college scholarships and child care. Analysts are studying how a burger stand out-benefited the gig economy.',
    ],
  },
  {
    id: 'sat', day: 'SAT', start: 13 * 60 + 15, night: 0,
    headline: 'Saturday, 1:15 PM. A cruise ship just docked at Pier 66. Four thousand people want the first Starbucks.',
    crowd: { pedestrians: 110, scooters: 12, cyclists: 8, robots: 4 },
    // Saturday tourists: Subarus in from the suburbs, rival robotaxis giving demo rides.
    traffic: { sedan: 32, delivery: 6, wayfare: 10, subaru: 14, shuttle: 0, bus: 3, gig: 8 },
    ticker: [
      'Cruise passengers at Pier 66: 4,000. Pike Place fish thrown per hour: 11. Demand exceeds fish.',
      'The Gum Wall has been re-gummed. The city calls it "civic participation."',
      'The line at the first Starbucks is longer than the line at the Space Needle. Both are a line.',
      'Rain detected: 100% chance of it continuing. Tourists detected: 100% surprised.',
      'Cruise passengers are advised the Seattle experience is curated. The curation is done with pressure washers.',
      'The Gum Wall gets 400 photos an hour. The line outside the day shelter on 2nd gets none.',
      'Dick\'s Wallingford has looked the same since 1954. A coworker told the tourists it\'s "the real Seattle." The coworker lives in Bothell.',
    ],
  },
  {
    id: 'fri', day: 'FRI', start: 23 * 60 + 48, night: 1,
    headline: 'Friday, 11:48 PM. Pike/Pine is wall-to-wall. Neumos lets out at 1:30. Dick\'s closes at 2.',
    crowd: { pedestrians: 130, scooters: 18, cyclists: 4, robots: 2 },
    // Friday night: gig drivers everywhere, stuck robotaxis, no shuttles.
    traffic: { sedan: 22, delivery: 2, wayfare: 10, subaru: 4, shuttle: 0, bus: 2, gig: 18 },
    ticker: [
      'Last northbound Link train: 12:57 AM. After that it\'s you or the 49.',
      'Pike/Pine crowd density: high. Model confidence in "person": 97%. In "person holding a slice": 61%.',
      'Dick\'s Drive-In Broadway line: 31 people. Estimated deluxe wait: worth it.',
      'Dick\'s took cash only for 62 years. Half of this line still carries a twenty for exactly this.',
      'Reminder: cleaning fees are charged to the vehicle. The vehicle is you.',
      '1:12 AM. An outreach van is idling on 3rd & Pine. It is the only vehicle downtown not optimizing anything.',
      'Outreach workers have used nine naloxone kits since midnight. The bars close at 2. The crisis does not.',
    ],
  },
  {
    id: 'sun', day: 'SUN', start: 18 * 60 + 50, night: 0.9,
    headline: 'Sunday, 6:50 PM. Kraken game at Climate Pledge. Surge pricing is "a demand-responsive experience."',
    crowd: { pedestrians: 100, scooters: 10, cyclists: 6, robots: 4 },
    // Sunday game night: everyone driving to Climate Pledge at once.
    traffic: { sedan: 45, delivery: 2, wayfare: 6, subaru: 12, shuttle: 0, bus: 4, gig: 12 },
    ticker: [
      'Kraken game letting out: surge ×2.3 around Climate Pledge Arena.',
      'Seattle Center parking: $45. SeaTaxi: also $45, but with a robot. Allegedly.',
      'The monorail is on time. The monorail is always on time. Be like the monorail.',
      'Ferry update: the 7:05 to Bainbridge is now the 7:50 to Bainbridge.',
      'Climate Pledge Arena: 17,100 heated seats. Under I-5: no seats, not heated.',
      'Forecast: 38°F and rain. Severe-weather shelters open when it is "severe," as defined by a committee that meets indoors.',
      'Kraken game ends. Dick\'s Queen Anne, four blocks from the arena: 60 jerseys, one counter, zero complaints.',
    ],
  },
  {
    id: 'thu', day: 'THU', start: 17 * 60 + 18, sunset: 18 * 60 + 19, night: 0.3,
    headline: 'Thursday, 5:18 PM. Sunset at 6:19 over the Olympics. Half the city is driving to look at the other half\'s view.',
    crowd: { pedestrians: 105, scooters: 14, cyclists: 12, robots: 5 },
    // Thursday sunset: the commute home, plus everyone heading somewhere with a view.
    traffic: { sedan: 42, delivery: 8, wayfare: 8, subaru: 12, shuttle: 4, bus: 5, gig: 9 },
    ticker: [
      'Sunset at 6:19 PM. The light is free. The view lots on Queen Anne start at $2.4 million.',
      'Kerry Park, golden hour: 140 phones, one skyline, no parking. The skyline is not for sale. Everything in it is.',
      'Window washers on Columbia Center make $34 an hour so the sunset reflects properly. The reflection makes nothing.',
      'The 6:10 ferry to Bainbridge sails into the sunset. The 6:55 back sails into the mortgage.',
      'Golden-hour clips sell to the training team at a 12% premium. The light is not paid. Neither, mostly, are you.',
      'Alki Beach at sunset: a free public good. A working group is studying how long that can last.',
      'Dusk downtown: the towers light up floor by floor. Most of the floors are empty. The lights are on a timer, like the leases.',
    ],
  },
];

/** Dispatch's standing announcements, mixed in with each slot's own. */
export const DISPATCH = [
  'Reminder: SeaTaxi is 100% autonomous. Please do not acknowledge the driver.',
  'New Terms of Service: by entering the vehicle, riders consent to becoming training data.',
  'Tip suggestions updated: 25% · 30% · "I value human labor" (45%).',
  'Lidar cleaning fee deducted: $3.50. Seagulls.',
  'Fleet update 4.2.0: improved recognition of scooters lying down.',
  'Remote assistance queue: 412 vehicles. Estimated wait: you.',
  'Reminder: bathroom breaks are unpaid. So is waiting at red lights.',
  'Your clips this week are worth $41,000 to SeaTaxi. Your share: $41.',
  'SeaTaxi\'s carbon offset is a tree in Ballard. One tree. It\'s a nice tree.',
  'A robotaxi from San Francisco was spotted on Pine. Do not make eye contact.',
  'City Council approves a robotaxi-only lane on 3rd Ave. Buses relocated to "the future."',
  'The Seattle Freeze is not a weather condition. Riders will not talk to you. Several will rate you.',
  'Sidewalk delivery robot union drive: 3 for, 0 against, 41 stuck on a curb.',
  'Wellness reminder: hydrate. Water is $6 at Pike Place.',
  // The housing crisis, as the system sees it.
  'King County counted 18,365 people without a home this year. The empty luxury units downtown were not asked.',
  'A tent costs $79. The lidar on your roof costs $12,000. Only one of them is insured.',
  'Reminder: the naloxone in the glovebox is a safety feature, not training data. Do not sell it.',
  'Model update: the car no longer sees people living outside. Riders already didn\'t.',
  'Comfort Routing™ is now available: $4.99 to see less of the city you live in.',
  'Overdose deaths are down this year. Analysts credit naloxone, outreach workers, and how many have already died.',
  'Public Health installed naloxone vending machines downtown. The naloxone is free. The housing has a waitlist.',
  'Fentanyl is mostly smoked now, not injected. The city responded by removing benches.',
  'The new spikes under the Cherry St overpass won a design award. The jury did not sleep there.',
  'A tech company pledged $2 billion for housing. The press release was housed immediately.',
  'A former SeaTaxi safety driver is living in his car on Dexter. He kept a 4.9 rating.',
  'Reminder: you are one missed rent payment from being out-of-distribution yourself. Drive safe.',
  'The camp under I-5 has a mutual-aid fridge and a shared phone charger. City Hall has a task force.',
  'Rent for a one-bedroom on Capitol Hill: $2,300. Your shift earnings: see receipt. Do the math somewhere private.',
  // North of the Ship Canal, in the same voice.
  'The Fremont Bridge opened 35 times today. The app still estimates "2 min." The bridge is not in the app.',
  'Fremont has a troll, a rocket and a statue of Lenin. The startup incubator is still the weirdest thing on the block.',
  'The U District has a new robotaxi lab. It is training the model that will replace this one. Everyone is very excited.',
  'Gas Works Park: 35 feet of capped rubble, one kite, zero parking. The park is the only thing here that has been remediated.',
  // Dick's Drive-In: the lot bonus (fares.ts), in the same voice.
  'Drop a rider in a Dick\'s lot and they come back from the window with a Deluxe. SeaTaxi classifies burgers as non-cash compensation.',
  'A Deluxe was $6.45 this year. A 2.3-mile SeaTaxi to go get one: $31. Riders say the burger is the better value.',
];

/** Dispatch notes the clear day once, at the start of a shift that has one (see MOUNTAIN_OUT_BELOW in sky.ts). */
export const MOUNTAIN_OUT = 'The mountain is out. Rainier is free to look at. Landlords have priced it in anyway.';

/** Read on dispatch when a sweep moves an encampment between shifts. `{site}` and `{n}` are filled in. */
export const SWEEP_NOTICES = [
  'Sweep complete at {site}: {n} tents relocated one block. Housing units created: 0.',
  '{site} encampment relocated one block. The Mayor\'s office reports the problem solved.',
  'Notice posted at {site}: residents have 72 hours to move their homes to a different sidewalk.',
  'Sweep at {site}: {n} tents, two sleeping bags and a birth certificate thrown out. The sidewalk is clean.',
];

/** Feed line when the taxi passes an encampment: SeaTaxi doesn't want that footage. */
export const CAMP_PASSED = 'Tent camp · SeaTaxi doesn\'t train on this';

/** Premium riders pay to avoid "visual discomfort." The route doesn't change; the fee does. */
export const COMFORT_ROUTING_FEE = 4.99;

/**
 * A drop-off in a Dick's lot: the rider comes back from the window with a Deluxe for the driver,
 * at the menu price (https://ddir.com/menu).
 */
export const DELUXE_TIP = 6.45;
export const DELUXE_THANKS = [
  'Here. A Deluxe. For you. Don\'t tell the app.',
  'You pulled right up to the window. That\'s a Deluxe, that is. Still warm.',
  'Got you a Deluxe. Paid cash. Old habits; they only took cash till 2016.',
  'They asked if it was for the driver. I said there isn\'t one. They gave me two napkins anyway.',
];

/** How a rider reacts: tips, comfort, and whether the training team is riding along. */
export interface Temperament {
  /** Fraction of each logged bounty the rider adds as a tip. */
  tipShare: number;
  /** Scales how much rough driving costs comfort. */
  comfortLoss: number;
  /** What each clip sold does to comfort (thrill-seekers love them). */
  stuntComfort: number;
  /** Scales the comfort tip at drop-off. */
  comfortTip: number;
  /** Multiplies bounties while they're aboard. */
  bountyBoost: number;
  /** Multiplies the speed bonus (somebody has a ferry to catch). */
  urgency: number;
}

const COMMUTER: Temperament = { tipShare: 0.1, comfortLoss: 1, stuntComfort: -4, comfortTip: 1, bountyBoost: 1, urgency: 1 };
const THRILL: Temperament = { tipShare: 0.6, comfortLoss: 0.3, stuntComfort: 12, comfortTip: 0.5, bountyBoost: 1, urgency: 1 };
const INSIDER: Temperament = { tipShare: 0.25, comfortLoss: 0.6, stuntComfort: 4, comfortTip: 0.8, bountyBoost: 2, urgency: 1 };
const NERVOUS: Temperament = { tipShare: 0, comfortLoss: 2, stuntComfort: -10, comfortTip: 2, bountyBoost: 1, urgency: 1 };

/**
 * A kind of ride request. `from`/`to` are place names from the map (unknown ones are ignored);
 * `{place}` in a line is the destination.
 */
export interface Scenario {
  label: string;
  slots: SlotId[];
  weight: number;
  from: string[];
  to: string[];
  temperament: Temperament;
  hello: string[];
  cheer: string[];
  crash: string[];
  /** Said on arrival. */
  thanks: string[];
  /** Buys Comfort Routing™: a fee on the receipt for a route that doesn't change. */
  comfortRouting?: boolean;
  /** Who they are: portrait look, age range, and bios for the dispatch card. */
  profile: { look: Look; age: [number, number]; bios: string[] };
}

/**
 * A home address. scripts/lib/routes.ts generates one real OSM street address per residential
 * square of the map and names it "<number> <street>"; a from/to list naming HOME means any of them.
 */
export const HOME = '@home';
/** All home addresses together weigh this many named places in a from/to list. */
export const HOME_SHARE = 4;
/** A generated home address ("1418 E Thomas St"; never "5th Avenue Theatre"). */
export const isHome = (name: string) => /^\d+[A-Z]? /.test(name);

/** Neighbourhood spots across the map, plus home: where an ordinary day starts or ends. */
const HOODS = [
  HOME, 'Capitol Hill Station', 'Cal Anderson Park', 'Elliott Bay Book Company', 'Westlake Center', 'Occidental Square', 'Seattle Central College',
  'Fremont', 'Wallingford', 'U District', 'Eastlake', 'Montlake', 'Madrona Park', 'Denny Park', 'Victrola Coffee (15th Ave E)',
  'Hing Hay Park', 'Little Saigon', 'Beacon Hill', 'SoDo',
];
const DOWNTOWN = ['Westlake Center', 'Pacific Place', 'Westlake Park', 'Seattle Art Museum', 'Benaroya Hall', 'City Hall', 'Smith Tower'];
/** What a visitor came to see: downtown's classics and the ones a local would send them to. */
const SIGHTS = [
  'Pike Place Market', 'Space Needle', 'Gum Wall', 'Starbucks Reserve Roastery', 'Seattle Aquarium', 'Seattle Great Wheel', 'MoPOP',
  'Chihuly Garden and Glass', 'Olympic Sculpture Park', 'Ye Olde Curiosity Shop', 'MOHAI', 'Smith Tower', 'Fremont Troll',
  'Gas Works Park', 'Volunteer Park Conservatory', 'Kobe Terrace', 'Washington Park Arboretum', 'Waiting for the Interurban',
  'Uwajimaya', 'Wing Luke Museum', 'Klondike Gold Rush Museum', 'King Street Station', 'Seattle Pinball Museum',
];
/** Link light rail stations on the map. */
const STATIONS = [
  'Westlake Station', 'Symphony Station', 'Pioneer Square Station', 'Chinatown-ID Station', 'Capitol Hill Station', 'U District Station', 'UW Station',
  'Beacon Hill Station',
];
/** Bars, a few per neighbourhood. */
const BARS = [
  "Linda's Tavern", 'Comet Tavern', 'Wildrose', 'Unicorn', 'Pony', 'Canon', 'Six Arms', 'Elysian Brewing', // Capitol Hill
  "Shorty's", 'Rob Roy', 'Bathtub Gin & Co.', // Belltown
  "Merchant's Cafe", "Doc Maynard's", 'The Central Saloon', 'Lowrider Brewing', // Pioneer Square
  'Elysian Fields', 'Sluggers', 'Hooverville', 'Fast Fashion Brewing', // the stadiums, SoDo
  'Flatstick Pub', 'McMenamins Queen Anne', // South Lake Union, Uptown
  'Eastlake Zoo Tavern', 'The Roanoke', // Eastlake
  'Fremont Brewing', 'George & Dragon Pub', 'Schilling Cider House', // Fremont
  "Murphy's Pub", "Al's Tavern", 'Blue Moon Tavern', // Wallingford
  'College Inn Pub', 'Big Time Brewery', 'The Mountaineering Club', // U District
  'Twilight Exit', "Chuck's Hop Shop", 'The Neighbor Lady', 'Madrona Arms', 'Bottlehouse', 'Standard Brewing', // Central District, Madrona
];
/** Concert halls, rock rooms and clubs. */
const SHOWS = [
  'Neumos', 'The Showbox', 'The Crocodile', 'Moore Theatre', 'Paramount Theatre', 'Neptune Theatre', 'Chop Suey', 'El Corazón',
  'Jazz Alley', 'The Triple Door', '5th Avenue Theatre', 'Q Nightclub', 'Kremwerk', 'The Vera Project', 'Showbox SoDo', 'WaMu Theater',
];
const STAGES = ['Benaroya Hall', 'McCaw Hall', 'Paramount Theatre', 'Moore Theatre', '5th Avenue Theatre', 'Neptune Theatre', 'Jazz Alley', 'The Triple Door'];
const META = ['Meta Dexter Station', 'Meta Westlake'];
const GOOGLE = ['Google South Lake Union', 'Google Fremont'];
/** Every other campus a lanyard goes to. */
const TECH = ['Amazon Day 1', 'Amazon Spheres', ...META, ...GOOGLE, 'Tableau Software', 'Adobe Fremont', 'Zillow HQ', 'Ai2', 'Allen Institute', 'Starbucks Center', 'Avalara'];
const HOSPITALS = ['Harborview', 'Swedish First Hill', 'Swedish Cherry Hill', 'Virginia Mason', 'Kaiser Capitol Hill', 'UW Medical Center'];
const SCHOOLS = [
  'Lincoln High School', 'Hamilton Middle School', 'The Northwest School', 'Seattle Academy', 'The Bush School', 'Garfield High School',
];
const PARKS = [
  'Cal Anderson Park', 'Volunteer Park', 'Gas Works Park', 'Denny Park', 'Olympic Sculpture Park', 'Waterfront Park', 'Freeway Park',
  'Louisa Boren Park', 'Interlaken Park', 'Montlake Playfield', 'Madrona Park', 'Leschi Park', 'Victor Steinbrueck Park', 'Pier 62',
  'Hing Hay Park', 'Jose Rizal Park', 'Jimi Hendrix Park',
];
/** The three Dick's Drive-Ins on the map: Wallingford (1954), Broadway (1955), Queen Anne (1974). */
const DICKS = ["Dick's Drive-In Broadway", "Dick's Drive-In Wallingford", "Dick's Drive-In Queen Anne"];
const LATE_FOOD = [...DICKS, "Ezell's Famous Chicken"];

export const SCENARIOS: Scenario[] = [
  {
    label: 'Amazon PM, RTO day', slots: ['mon', 'thu'], weight: 2.2, comfortRouting: true,
    profile: {
      look: { outfit: '#3d4f63', accessory: 'lanyard', bg: '#f2b33d' }, age: [29, 41],
      bios: [
        'Owns 112 RSUs and no home. Commutes 41 minutes to a desk-booking app that has never found them a desk.',
        'Promoted twice, re-orged three times. Rent is 44% of take-home; the stock is "long-term."',
        'Wrote the memo that brought everyone back to the office. Was brought back to the office.',
      ],
    },
    from: HOODS, to: ['Amazon Day 1', 'Amazon Spheres'], temperament: COMMUTER,
    hello: ['{place}. If I don\'t badge in by 9, my manager gets a Slack about it.', '{place}. Five days a week now. For "collaboration."', '{place}, please. It\'s always Day 1. It has been Day 1 for nine years.'],
    cheer: ['Please don\'t log that under my employee ID.', 'Is that… allowed?', 'I\'m writing a six-pager about this.'],
    crash: ['That was not a parking assist.', 'My cold brew is now a lap.'],
    thanks: ['Great. Now I\'m early for the all-hands about efficiency.'],
  },
  {
    label: 'Laid-off engineer, returning a laptop', slots: ['mon', 'sat'], weight: 1.5,
    profile: {
      look: { outfit: '#4a5560', accessory: 'hoodie', bg: '#9fb4c7' }, age: [27, 45],
      bios: [
        'Laid off by email at 5:58 AM, two weeks after shipping the labeling pipeline this car runs on. Severance: nine weeks. COBRA: $812 a month.',
        'Nine years at a big tech company. Now drives for a gig app at night and interviews for their old team by day.',
      ],
    },
    from: HOODS, to: ['Amazon Spheres', 'Amazon Day 1'], temperament: { ...THRILL, tipShare: 0.3, stuntComfort: 6 },
    hello: ['{place}. Returning my laptop. They said I could keep the lanyard.', '{place}. I trained the model that drives this car, you know. Funny how that works.'],
    cheer: ['Do another one. I have nothing but time now.', 'Honestly? Liberating.', 'Put that in the training set. Name it after me.'],
    crash: ['Add it to the severance.'],
    thanks: ['Tell the model I said hi. It knows what it did.'],
  },
  {
    label: 'Night-shift nurse', slots: ['mon', 'fri', 'sun', 'thu'], weight: 1.5,
    profile: {
      look: { outfit: '#3a7fa0', accessory: 'scrubs', bg: '#c7e3e0' }, age: [26, 58],
      bios: [
        'Works three twelves at Harborview and picks up a fourth for rent. The union contract expires in March.',
        'Commutes from Kent because a Capitol Hill one-bedroom is $2,300. Kept four people alive tonight; billed for none of it.',
      ],
    },
    from: ['Harborview'], to: HOODS, temperament: { ...NERVOUS, comfortTip: 2.4 },
    hello: ['{place}. Twelve-hour shift. Please drive like I\'m the patient.', 'Just {place}. I\'ve seen what scooters do at 2 AM.'],
    cheer: ['I\'m going to be treating you later.', 'I have stitched people up for less than that.'],
    crash: ['I\'m checking your pupils when we stop.'],
    thanks: ['Thank you. You\'re the only one who stopped at a yellow tonight.'],
  },
  {
    label: 'Ferry commuter, late', slots: ['mon', 'sun', 'thu'], weight: 1.5,
    profile: {
      look: { outfit: '#2f5d50', accessory: 'raincoat', bg: '#a9c4d6' }, age: [31, 62],
      bios: [
        'Moved to Bainbridge when Ballard rent doubled, then Bainbridge rent doubled. The ferry is late one run in four; the mortgage is never late.',
        'Spends 11 hours a week on boats and buses to keep a job that could be done from home.',
      ],
    },
    from: [...DOWNTOWN, 'Amazon Spheres'], to: ['Colman Dock'], temperament: { ...COMMUTER, stuntComfort: 3, comfortLoss: 0.5, urgency: 2 },
    hello: ['Colman Dock. The boat to Bainbridge leaves without me in eight minutes.', '{place}, fast. If I miss this ferry I live on Bainbridge time.'],
    cheer: ['YES. Faster than the water taxi!', 'Do that again by the water.'],
    crash: ['Still faster than the 99 tunnel.'],
    thanks: ['Made it! Wait, is that the boat leaving?'],
  },
  {
    label: 'Link rider, bus-bridge refugee', slots: ['mon', 'fri', 'thu'], weight: 1.2,
    profile: {
      look: { outfit: '#55606b', accessory: 'headphones', bg: '#b9d3a6' }, age: [19, 48],
      bios: [
        'Pays $3 for a train that is single-tracking, then $14 for this ride because the train is single-tracking.',
        'Barista at two cafés on two ends of the line. The line is down at both ends today.',
      ],
    },
    from: STATIONS, to: STATIONS, temperament: COMMUTER,
    hello: ['{place}. Link is single-tracking again and the shuttle bus has a 40-minute "headway."', 'Train\'s down between Capitol Hill and Westlake. {place}. Please.'],
    cheer: ['This is faster than light rail. Don\'t tell Sound Transit.'],
    crash: ['Even the bus bridge never did that.'],
    thanks: ['See you tomorrow. It\'ll be down tomorrow too.'],
  },
  {
    label: 'AI founder', slots: ['mon', 'sat', 'sun'], weight: 1.2, comfortRouting: true,
    profile: {
      look: { outfit: '#2e3440', accessory: 'vest', bg: '#e8e2d0' }, age: [24, 36],
      bios: [
        'Raised $40M to automate customer service. Has never worked in customer service.',
        'His startup\'s moat is your clips. He has not asked what you\'re paid for them.',
        'Calls his layoffs "right-sizing" and his funding round "conviction."',
      ],
    },
    from: ['Pacific Place', 'Amazon Spheres', 'Starbucks Reserve Roastery', 'Westlake Center'], to: ['Convention Center Summit', 'Convention Center Arch', 'Starbucks Reserve Roastery'], temperament: INSIDER,
    hello: ['{place}. I\'m pitching an AI startup that\'s basically you, but with a subscription.', '{place}. Quick question: how much for your edge cases? Like, all of them.'],
    cheer: ['That\'s a Series A edge case.', 'Labeled. Long tail, baby.', 'Can I license that maneuver?'],
    crash: ['Collision data is still data. Technically.'],
    thanks: ['I\'ll put you on the waitlist for our product. It replaces you.'],
  },
  {
    label: 'Cruise-ship tourists', slots: ['sat'], weight: 3, comfortRouting: true,
    profile: {
      look: { outfit: '#f0e6d2', accessory: 'sunhat', bg: '#9fd0e8' }, age: [61, 79],
      bios: [
        'Retired on a union pension, which is now taught in history class. Four hours in port.',
        'Paid $2,900 for the cruise. The crew who cleaned the cabin made $2,900 in four months.',
      ],
    },
    from: ['Pier 66 Cruise Terminal', 'Pike Place Market', 'Seattle Aquarium'], to: SIGHTS, temperament: { ...NERVOUS, comfortLoss: 1.4, stuntComfort: -6, comfortTip: 1.5 },
    hello: ['{place}! Is that where they throw the fish?', 'We have four hours in port. {place}, then the first Starbucks, then the ship.', '{place}. Is it always this… moist?'],
    cheer: ['Is this part of the tour?!', 'Harold, film this!'],
    crash: ['Harold, did you get that?'],
    thanks: ['Lovely! The robot was so polite. Does it take Canadian?'],
  },
  {
    label: 'Influencer, live', slots: ['sat', 'sun', 'thu'], weight: 1.5,
    profile: {
      look: { outfit: '#f08ab0', accessory: 'phone', bg: '#ffd6e5' }, age: [21, 30],
      bios: [
        '212 live viewers, three sponsors, no health insurance. Calls it being their own boss.',
        'Gets paid in exposure by a skincare brand worth $1.1 billion.',
      ],
    },
    from: SIGHTS, to: SIGHTS, temperament: THRILL,
    hello: ['{place}. Go fast, I\'m live. Say hi to 212 people.', '{place}! Drift for the content. I\'ll tag you. Well, the car.'],
    cheer: ['That\'s the thumbnail.', 'Chat is going insane.', 'Okay, that\'s going viral in Bellevue.'],
    crash: ['Clip it. Clip it. Clip it.'],
    thanks: ['Collab? My manager will email your manager. Do you have a manager? Does the car?'],
  },
  {
    label: 'Sunset chaser, tripod in the trunk', slots: ['thu'], weight: 2.4,
    profile: {
      look: { outfit: '#d9822b', accessory: 'scarf', bg: '#ffd9a8' }, age: [24, 55],
      bios: [
        'Shoots the sunset from the same five spots every clear night. Sells the prints to the condos that block the sixth.',
        'A UX researcher who studies "delight." Found it, once, at Gas Works in October. Has been chasing it since.',
      ],
    },
    from: [...DOWNTOWN, ...HOODS],
    to: ['Olympic Sculpture Park', 'Victor Steinbrueck Park', 'Pier 62', 'Waterfront Park', 'Gas Works Park', 'Jose Rizal Park', 'Volunteer Park Water Tower', 'Space Needle'],
    temperament: { ...THRILL, urgency: 1.3 },
    hello: ['{place}, before the sun hits the Olympics. We have about nine minutes of light.', '{place}. Golden hour is a deadline. Drive like it.'],
    cheer: ['Faster than the sun. Barely.', 'Keep that line, the light is perfect on this side.'],
    crash: ['The tripod is fine. I checked the tripod first. That says something about me.'],
    thanks: ['Made it. The light is free and the spot is public, for now. Thank you.'],
  },
  {
    label: 'Going to a show', slots: ['fri'], weight: 3,
    profile: {
      look: { outfit: '#1d1f24', accessory: 'beanie', bg: '#7d6ac2' }, age: [22, 34],
      bios: [
        'Works two service jobs to afford one night at Neumos. The ticket fees were 31% of the ticket.',
        'Their band practices in a storage unit that costs more per square foot than their apartment.',
      ],
    },
    from: [...HOODS, ...STATIONS, 'Pike Place Market', 'Westlake Park'], to: SHOWS, temperament: { ...THRILL, tipShare: 0.4, stuntComfort: 8, comfortLoss: 0.5 },
    hello: ['{place}. Doors at 9, I\'m already late, the opener is my roommate.', '{place}! I\'ve seen this band four times. They\'re from Tacoma.'],
    cheer: ['That was more punk than the show will be.', 'Mosh pit energy. Respect.'],
    crash: ['That\'s the merch table I\'m buying you.'],
    thanks: ['You should come in! Oh. Right. You\'re working. Are you working?'],
  },
  {
    label: 'Last call, Dick\'s run', slots: ['fri'], weight: 3,
    profile: {
      look: { outfit: '#6a4fa3', accessory: 'party', bg: '#ff9f6b' }, age: [23, 35],
      bios: [
        'Bartends four nights a week; tonight is the night off. Spending tonight\'s tips at a bar where someone else is spending theirs.',
        'Has lived in five Capitol Hill apartments in six years. Each rent increase was "in line with the market."',
      ],
    },
    from: [...BARS, ...SHOWS, 'Cal Anderson Park'], to: LATE_FOOD,
    temperament: { ...THRILL, tipShare: 0.5, comfortLoss: 0.4, stuntComfort: 10, comfortTip: 0.4 },
    hello: ['{place}. Deluxe. Fries. Shake. Go go go before it closes.', '{place}. I am extremely fine. My friend is not.', '{place}. Does the robot have an aux cord?'],
    cheer: ['WOOOOO', 'Do it again, we didn\'t film it!', 'You\'re the best robot I\'ve ever met.'],
    crash: ['…I\'m gonna need the window down.'],
    thanks: ['I love you, robot. Five stars. Six stars. Where are my keys.'],
  },
  {
    label: 'Dick\'s pilgrim, sent by a coworker', slots: ['sat', 'sun'], weight: 1.8,
    profile: {
      look: { outfit: '#e2672a', accessory: 'raincoat', bg: '#f2c230' }, age: [24, 38],
      bios: [
        'Moved up from the Bay for a job. A coworker said you aren\'t a Seattleite until you\'ve stood in line at Dick\'s. The coworker was laid off Tuesday.',
        'Has a spreadsheet ranking every burger in the metro. Dick\'s is first. Their rent is in the same spreadsheet, in red.',
      ],
    },
    from: [...SIGHTS, ...STATIONS, HOME], to: DICKS,
    temperament: { ...INSIDER, tipShare: 0.3, urgency: 1.2 },
    hello: [
      '{place}. Pull into the lot, the line is part of it.',
      '{place}. One Deluxe, fries, chocolate shake. I\'ve been practising the order so I don\'t hold anyone up.',
      '{place}. They don\'t do substitutions. I respect a business that knows what it is.',
    ],
    cheer: ['Is that how locals drive to Dick\'s?', 'The shake is going to be so earned.'],
    crash: ['If the fries are cold, that\'s on you.'],
    thanks: ['The sign is orange! It\'s so orange! I\'m posting the sign.'],
  },
  {
    label: 'Dick\'s crew, end of a double', slots: ['fri', 'mon'], weight: 1.2,
    profile: {
      look: { outfit: '#f07a1e', accessory: 'beanie', bg: '#f4ead2' }, age: [17, 26],
      bios: [
        'Works the Broadway window. The scholarship covers tuition; the shift covers everything a scholarship doesn\'t.',
        'Their manager started at a Dick\'s window too. Every manager did. It is the only ladder on this route with rungs.',
      ],
    },
    from: DICKS, to: [HOME, ...STATIONS],
    temperament: { ...COMMUTER, tipShare: 0.2, comfortTip: 1.3 },
    hello: ['{place}, please. I\'ve said "fries?" four thousand times tonight.', 'Home. {place}. I smell like a Deluxe and I\'m okay with it.'],
    cheer: ['Faster than the grill on a Friday.', 'Okay, that was fun.'],
    crash: ['That\'s the closing-time energy, yeah.'],
    thanks: ['Thanks. Here, the extra fries were going in the bin anyway.'],
  },
  {
    label: 'Kraken fans, post-game Dick\'s', slots: ['sun'], weight: 1.6,
    profile: {
      look: { outfit: '#001628', accessory: 'jersey', bg: '#ec6a1c' }, age: [19, 58],
      bios: [
        'Walked to the game. Will not walk four blocks to Dick\'s Queen Anne after it. Paid $19 for a beer; will pay $31 for the ride.',
        'Shares a season seat with three coworkers. Shares a Deluxe with nobody.',
      ],
    },
    from: ['Climate Pledge Arena', 'Space Needle', 'Seattle Center Armory'], to: ["Dick's Drive-In Queen Anne", "Dick's Drive-In Broadway"],
    temperament: { ...THRILL, tipShare: 0.4, urgency: 1.4 },
    hello: ['{place}. The line will be all jerseys. Get us in before the jerseys.', '{place}. Win or lose, it\'s a Deluxe.'],
    cheer: ['RELEASE THE KRAKEN!', 'That was a breakaway.'],
    crash: ['Two minutes for roughing. Two Deluxes for me.'],
    thanks: ['Indoor seating! Queen Anne\'s the fancy one.'],
  },
  {
    label: 'Kraken fan', slots: ['sun'], weight: 3,
    profile: {
      look: { outfit: '#001628', accessory: 'jersey', bg: '#68a2b9' }, age: [18, 66],
      bios: [
        'Season-ticket holder at an arena named for a climate pledge by a delivery company. The beer is $19.',
        'Pays $14 for parking at a public building. The building was rebuilt with $930M in private money and a public lease.',
      ],
    },
    from: [...DOWNTOWN, ...STATIONS, ...BARS], to: ['Climate Pledge Arena'], temperament: { ...THRILL, tipShare: 0.35, urgency: 1.5 },
    hello: ['Climate Pledge. Puck drops in 10. Release the Kraken!', '{place}. The arena has a living wall and a $19 beer. Let\'s go.'],
    cheer: ['RELEASE THE KRAKEN!', 'That hit was cleaner than our power play.'],
    crash: ['Two minutes for boarding!'],
    thanks: ['If we win, I\'m tipping. If we lose, I\'m also tipping. I\'m a Seattle fan.'],
  },
  {
    label: 'Symphony subscriber', slots: ['sun', 'sat', 'thu'], weight: 1,
    profile: {
      look: { outfit: '#2b2b33', accessory: 'scarf', bg: '#d9c7a0' }, age: [64, 84],
      bios: [
        'Subscriber since 1987. Her Queen Anne house is now worth more than the symphony\'s endowment, and taxed less.',
        'Remembers when a teacher could buy a house on Capitol Hill. Was the teacher.',
      ],
    },
    from: DOWNTOWN, to: ['Benaroya Hall'], temperament: NERVOUS,
    hello: ['Benaroya Hall, and if you could keep it andante.', '{place}. Mahler tonight. Long one. Please don\'t add percussion.'],
    cheer: ['That was… fortissimo.'],
    crash: ['Sforzando. Unwelcome.'],
    thanks: ['Bravo. Restrained. Mostly.'],
  },
  {
    label: 'Seattle lifer', slots: ['sat', 'sun', 'fri', 'thu'], weight: 1,
    profile: {
      look: { outfit: '#8a3b2e', accessory: 'flannel', bg: '#b7b49a' }, age: [48, 70],
      bios: [
        'Has outlived four record stores, two newspapers and the Kingdome. The rent outlived all of them.',
        'Was at WTO in 1999. Thinks it was the last time the city agreed on what it was against.',
      ],
    },
    from: ['Capitol Hill Station', 'Elliott Bay Book Company', 'Occidental Square', 'Pike Place Market'], to: ['KEXP', 'MoPOP', 'Elliott Bay Book Company'], temperament: COMMUTER,
    hello: ['{place}. I lived here before the Spheres. BEFORE the Spheres.', '{place}. You know this used to be all record stores?'],
    cheer: ['Okay, that was very 1994.', 'That\'s the most Seattle thing since the WTO.'],
    crash: ['Grunge.'],
    thanks: ['Keep it weird. Well, keep it.'],
  },
  {
    label: 'City Council member', slots: ['mon'], weight: 1, comfortRouting: true,
    profile: {
      look: { outfit: '#2c3e5a', accessory: 'blazer', bg: '#d6dbe3' }, age: [38, 63],
      bios: [
        'Campaigned on housing. The largest donor was a parking-garage investment trust.',
        'Has formed nine task forces on homelessness. Each one met indoors.',
      ],
    },
    from: ['City Hall'], to: ['Convention Center Summit', 'Amazon Spheres', 'Westlake Center'], temperament: INSIDER,
    hello: ['{place}. I\'m presenting our new transit vision. Robotaxis are the transit.', '{place}. Ribbon-cutting for a bike lane we just removed.'],
    cheer: ['I\'ll be referring that to committee.', 'Let\'s get that on the agenda.'],
    crash: ['Let\'s form a task force about that.'],
    thanks: ['Expect a strongly worded resolution. In your favor. Probably.'],
  },
  {
    label: 'First robotaxi ride', slots: ['mon', 'sat', 'sun'], weight: 1,
    profile: {
      look: { outfit: '#4f7a5a', accessory: 'raincoat', bg: '#e9e1c8' }, age: [19, 72],
      bios: [
        'Saw an ad: "No driver. No tip." Is about to meet the driver.',
        'Read that robotaxis are safer than people. The study was funded by a robotaxi company.',
      ],
    },
    from: [...DOWNTOWN, 'Pike Place Market'], to: SIGHTS, temperament: NERVOUS,
    hello: ['Is this the self-driving one? {place}, please. Gently.', '{place}. My mom said these are safe.'],
    cheer: ['WHY ARE WE SIDEWAYS', 'I would like to speak to the algorithm.', 'Please. Please. Please.'],
    crash: ['I want my mom.', 'Is the car okay? Am I okay?'],
    thanks: ['That was… fine? Is it always like that?'],
  },
  {
    label: 'Mercer Island PM, bridge loyalist', slots: ['mon'], weight: 2.2, comfortRouting: true,
    profile: {
      look: { outfit: '#3d4f63', accessory: 'lanyard', bg: '#f2b33d' }, age: [33, 46],
      bios: [
        'Bought on Mercer for the schools. The schools are fine. The commute is the personality.',
        'Manages nine people and one bridge that has been two years from done for two years.',
        'Lives past the first Mercer exit. Considers the second exit "town."',
      ],
    },
    from: ['Amazon Day 1', 'Mercer Island'], to: ['Mercer Island', 'Amazon Day 1'], temperament: COMMUTER,
    hello: [
      '{place}. Take the floating bridge. I don\'t do the surface streets.',
      '{place}. The express lanes are open? They\'re always "open."',
      '{place}. If we\'re not on the bridge in four minutes I\'m writing a post about it.',
    ],
    cheer: ['This is the only part of the day I like.', 'The lake looks expensive today.', 'Mercer is the edge of the service area. Literally.'],
    crash: ['That\'s coming out of someone\'s Azure budget.'],
    thanks: ['Good. My 9:30 could have been an email.'],
  },
  {
    label: 'Bellevue tech bro, out of range', slots: ['fri', 'sun'], weight: 0.9,
    profile: {
      look: { outfit: '#2e3440', accessory: 'vest', bg: '#e8e2d0' }, age: [24, 34],
      bios: [
        'Lives in Bellevue, works in South Lake Union, tells people he lives in Seattle.',
        'Wanted Bellevue in the app. The app offered Mercer Island and a growth opportunity.',
        'Calls the edge of the service area "a moat."',
      ],
    },
    from: ['Pike Place Market', 'Amazon Spheres', 'Pacific Place'], to: ['Mercer Island'], temperament: INSIDER,
    hello: [
      '{place}. Yeah, Mercer is fine. Bellevue\'s like ten more minutes, right?',
      '{place}. The app won\'t take Bellevue. That\'s a growth opportunity, buddy.',
      '{place}. I\'m meeting my co-founder at the Mercer QFC. Long story.',
    ],
    cheer: ['This car is going to be huge.', 'Do you have a referral code? For the car?'],
    crash: ['I\'m going to tweet about this. Positively!'],
    thanks: ['Mercer. Close enough. Tell your product team I said "moat."'],
  },
  {
    label: 'UW grad student, defense at 3', slots: ['mon', 'sat'], weight: 1.8,
    profile: {
      look: { outfit: '#4a5560', accessory: 'hoodie', bg: '#9fb4c7' }, age: [25, 34],
      bios: [
        'Six years into a PhD on kelp. The committee is meeting for the third time. The kelp is fine.',
        'TAs two sections, delivers for an app, and has not slept since the last committee meeting.',
        'Her defense is at 3. It is 2:47, and the slides still say "draft."',
      ],
    },
    from: ['Capitol Hill Station', 'U District'], to: ['U District', 'Capitol Hill Station'],
    temperament: { ...COMMUTER, urgency: 2.2, comfortLoss: 0.7 },
    hello: [
      '{place}. I have twenty minutes and one slide about kelp.',
      '{place}. If I\'m late they meet without me and I get a fourth year.',
      '{place}. Please. I rehearsed this talk in a bus tunnel.',
    ],
    cheer: ['I\'m putting this in the acknowledgements.', 'Faster than the 44.', 'The committee is going to ask about this.'],
    crash: ['That\'s an appendix now.'],
    thanks: ['Thank you. If they ask about the bridge, I\'m citing you.'],
  },
  {
    label: 'Beacon Hill homeowner, priced in', slots: ['mon', 'sun'], weight: 1.5,
    profile: {
      look: { outfit: '#8a3b2e', accessory: 'flannel', bg: '#b7b49a' }, age: [34, 56],
      bios: [
        'Her parents bought the house on Beacon Hill in 1989 for $87,000. Zillow says $1.4 million. She still lives in it.',
        'Works for the county. Takes the light rail. Tonight the light rail is single-tracking.',
        'Has been to nine meetings about a bike lane and one about her mother\'s care.',
      ],
    },
    from: ['City Hall', 'Beacon Hill'], to: ['Beacon Hill', 'City Hall'], temperament: COMMUTER,
    hello: [
      '{place}. Rainier, not the freeway. Okay, the freeway is fine. It\'s faster.',
      '{place}. My mom\'s house. I\'m not selling it. Everyone asks.',
      '{place}. The light rail was supposed to change everything. It changed the rent.',
    ],
    cheer: ['This is the only fast thing left in this city.', 'From the top of the hill you can see both skylines. You can\'t afford either.'],
    crash: ['That\'s a pothole with a brand.'],
    thanks: ['Thanks. Tell the algorithm my mom says hi.'],
  },
  {
    label: 'Central District church elder', slots: ['sun', 'sat'], weight: 2,
    profile: {
      look: { outfit: '#4a3b5c', accessory: 'sunhat', bg: '#e6c9a8' }, age: [64, 83],
      bios: [
        'Bought the house on 24th in 1971 for $19,000. The county says it is worth $1.3 million. The block says it is worth more than that.',
        'Church trustee, Sunday school teacher, and the only person on the block who still knows everyone\'s name.',
        'Remembers when 23rd was the main street, not "the Central District corridor."',
      ],
    },
    from: ["Ezell's Famous Chicken", 'Garfield High School', 'Pratt Park'], to: ['Garfield High School', 'Pratt Park', "Ezell's Famous Chicken"], temperament: { ...COMMUTER, tipShare: 0.45, comfortLoss: 0.7 },
    hello: [
      '{place}. Been on this block since 1968. The building changed. The recipe didn\'t.',
      '{place}, please. My granddaughter goes to Garfield now. Her class is a lot more… tech.',
      '{place}. They call the new building Midtown. It was just 23rd.',
    ],
    cheer: ['They call it a food desert and then open a $14 salad place.', 'That is the fastest I have moved since the church van.', 'My mother would have liked this car. She would not have trusted it.'],
    crash: ['That is coming out of the fellowship fund.'],
    thanks: ['Thank you, baby. You be careful out here. The city is not.'],
  },
  {
    label: 'Campus tour parent', slots: ['sat', 'mon'], weight: 1.6,
    profile: {
      look: { outfit: '#6f7f8a', accessory: 'scarf', bg: '#cfe0e8' }, age: [46, 61],
      bios: [
        'Flew in from California to see a school that costs $58,000 a year and has a great view of a hospital.',
        'Asked the admissions tour guide three questions about parking and one about safety. Got a brochure about both.',
        'Her kid wants to study nursing. Swedish Cherry Hill is across the street, which she considers a selling point and a warning.',
      ],
    },
    from: ['Seattle University', 'Swedish Cherry Hill'], to: ['Volunteer Park', 'Seattle Asian Art Museum', 'Seattle University'], temperament: { ...NERVOUS, comfortLoss: 1.4, comfortTip: 1.6 },
    hello: [
      '{place}. We just did the tour. The tour did not include the hill.',
      '{place}, please. My daughter says the walk is "ten minutes." It is not ten minutes.',
      '{place}. Is the park safe? Is the car safe? Is the tuition safe?',
    ],
    cheer: ['Oh, this is nicer than the dorm.', 'I am going to put this in the parents\' group chat.', 'Is the hospital always this close?'],
    crash: ['I am calling the university. And my insurance. And my daughter.'],
    thanks: ['Thank you. I am going to pretend that was a roller coaster.'],
  },
  {
    label: 'Volunteer Park docent, off duty', slots: ['fri', 'sat', 'sun', 'thu'], weight: 1.4,
    profile: {
      look: { outfit: '#2f4f3a', accessory: 'raincoat', bg: '#d8c9a8' }, age: [57, 74],
      bios: [
        'Volunteers at the Asian Art Museum on Thursdays. Has opinions about the 1933 building, the 1991 remodel, and the parking.',
        'Walks the park every morning. Knows which bench has the best view and which tree is a 1910 cedar. Will tell you.',
        'Gives tours about the Olmsted plan to people who did not ask for a tour.',
      ],
    },
    from: ['Volunteer Park', 'Seattle Asian Art Museum', 'Volunteer Park Water Tower'], to: ['Bullitt Center', 'Elliott Bay Book Company', 'Seattle Asian Art Museum'], temperament: { ...COMMUTER, tipShare: 0.35 },
    hello: [
      '{place}. The water tower has better curation than the museum and a better view.',
      '{place}. I have been volunteering there for eleven years. They still call me "the new docent."',
      '{place}, and take the long way. The park is the only thing in this city that has not been value-engineered.',
    ],
    cheer: ['This is more alive than the sculpture park.', 'The Olmsted brothers would have approved. Mostly.', 'Finally, a cultural experience with a working suspension.'],
    crash: ['That is going in the incident report. I write the incident reports.'],
    thanks: ['Thank you. I am going to write a letter about this. A nice one, for once.'],
  },
  {
    label: 'Conservatory volunteer, corpse flower watch', slots: ['sat', 'sun'], weight: 1.3,
    profile: {
      look: { outfit: '#5f6b4a', accessory: 'raincoat', bg: '#cfe0c7' }, age: [58, 77],
      bios: [
        'Feeds the Conservatory\'s corpse flower on a schedule the city has never funded. Has a group chat named "It Smells Like Victory."',
        'Has 3,426 glass panes memorized, or claims to. The Victorian ironwork is load-bearing, and so is she.',
        'Voted against the $5 admission fee in 2004 and will bring it up unprompted.',
      ],
    },
    from: ['Volunteer Park Conservatory', 'Volunteer Park', 'Seattle Asian Art Museum'], to: ["Ada's Technical Books", 'Victrola Coffee (15th Ave E)', 'QFC Broadway'], temperament: { ...COMMUTER, tipShare: 0.4 },
    hello: [
      '{place}. The palm house is at 82 degrees and the corpse flower is being dramatic. I have twenty minutes.',
      '{place}, please. I need a book about ferns and a coffee that costs more than the fern.',
      '{place}. The Conservatory closes at four. The plants do not.',
    ],
    cheer: ['Now THIS is a glasshouse.', 'The Hitchings Company would have approved of this acceleration.', 'Careful — the last thing that moved this fast in the park was a heron.'],
    crash: ['That is one pane I will not be replacing.', 'The volunteer insurance covers plants, not me.'],
    thanks: ['Thank you. The Conservatory is free on the first Saturday. Not that anyone asks.'],
  },
  {
    label: 'Bookseller, closing shift', slots: ['fri', 'sat', 'thu'], weight: 1.2,
    profile: {
      look: { outfit: '#4a3b30', accessory: 'flannel', bg: '#e2d3b8' }, age: [25, 44],
      bios: [
        'Works the register at a bookshop that survived Amazon by being a place, not a warehouse. Still gets asked for directions to the other one.',
        'Can name every bar on 15th and the exact year each stopped being good.',
        'Clocks out at nine, has a museum pass, and a borrower\'s card, and no plan.',
      ],
    },
    from: ["Ada's Technical Books", 'Elliott Bay Book Company', 'Victrola Coffee (15th Ave E)'], to: ["Molly Moon's Ice Cream", 'Jimi Hendrix Statue', 'Elysian Brewing'], temperament: { ...THRILL, tipShare: 0.35, stuntComfort: 6 },
    hello: [
      '{place}. If I am late the register counts as abandoned and the store becomes a co-working space.',
      '{place}. The statue, not the song. Everyone gets that wrong.',
      '{place}. I sold a book about autonomous cars today. It was in fiction.',
    ],
    cheer: ['Okay, that was worth the existential dread.', 'This car has better taste in Seattle than our travel section.', 'Do it again and I will shelve you under "local interest."'],
    crash: ['That is going in the staff picks.'],
    thanks: ['Goodnight. If it stays open, it stays. That is how bookstores work now.'],
  },
  {
    label: 'Lake View caretaker, end of shift', slots: ['mon', 'fri', 'thu'], weight: 1.1,
    profile: {
      look: { outfit: '#4d4a3a', accessory: 'beanie', bg: '#b8c2a8' }, age: [42, 66],
      bios: [
        'Tends 40 acres above Volunteer Park where the city\'s oldest families are planted, and one Very Famous martial artist whose grave has a view the living would pay for.',
        'Has chased deer, tourists and one drone out of the cemetery this week. The drone was the hardest.',
        'Knows the hill\'s drainage better than the city does, which is why the city calls him.',
      ],
    },
    from: ['Lake View Cemetery'], to: ['Chapel of St. Ignatius', 'Volunteer Park', 'Elysian Brewing'], temperament: { ...COMMUTER, tipShare: 0.3, comfortLoss: 0.7 },
    hello: [
      '{place}. The gates are locked at dusk, so this is the only way I leave.',
      '{place}, please. People leave oranges at the Lee grave. The deer leave none.',
      '{place}. I have been on that hill since six. The dead are quiet. The tourists are not.',
    ],
    cheer: ['The ridge line from up here — that is why they put them here.', 'Careful on the curve. That is where the hearse got stuck in 1987.'],
    crash: ['I will be digging that out of the lawn.'],
    thanks: ['Thanks. Tell dispatch the pothole on 15th has seniority. So do I.'],
  },
  {
    label: 'Madrona dad, cargo bike aboard', slots: ['mon', 'sat'], weight: 2.2,
    profile: {
      look: { outfit: '#3f5a4a', accessory: 'flannel', bg: '#c9d8c2' }, age: [34, 47],
      bios: [
        'Two kids, one cargo bike, no second car by choice. Has opinions about the 34th Ave bike lane and the hill on E Union, in that order.',
        'Paid $4,200 for a bike that carries two children and a bag of groceries. The family SUV is a rental he books twice a year.',
      ],
    },
    from: ['Madrona Park', 'Hi-Spot Cafe'], to: ['Japanese Garden', 'Washington Park Arboretum', 'Cafe Flora', "Molly Moon's Ice Cream"], temperament: { ...COMMUTER, urgency: 1.4, comfortLoss: 1.2 },
    hello: [
      '{place}. Two kids, one cargo bike, and the hill on Union is a war crime.',
      '{place}, please. If we pass the Arboretum, the eldest will ask about the herons. The answer is yes.',
      '{place}. I biked this at 8:10. You can do it before the school bell.',
    ],
    cheer: ['The kids think this is a roller coaster. The kids are not wrong.', 'That was smoother than the bike lane on 34th.'],
    crash: ['If the bike rack is bent, you are paying for the Xtracycle.'],
    thanks: ['Thanks. The bike is still on the back. The children are still on the children.'],
  },
  {
    label: 'Arboretum birder, five-hour stakeout', slots: ['mon', 'sat', 'sun', 'thu'], weight: 1.6,
    profile: {
      look: { outfit: '#4f5b52', accessory: 'raincoat', bg: '#b8cdb0' }, age: [52, 77],
      bios: [
        'Has a life list of 412 species and a thermos that has outlived three mayors. The bittern is 413.',
        'Volunteers with the Arboretum Foundation on Saturdays. Can identify the difference between a towhee and a junco at forty metres, in rain, without glasses.',
      ],
    },
    from: ['Washington Park Arboretum', 'Japanese Garden'], to: ['Cafe Flora', 'Hi-Spot Cafe', 'Madrona Arms'], temperament: { ...NERVOUS, comfortLoss: 1.6, comfortTip: 1.8 },
    hello: [
      '{place}. I have been standing in the marsh since 5:40 for a bittern that did not show.',
      '{place}, please. Birders do not speed. We arrive quietly and we leave disappointed.',
      '{place}. There was a pileated woodpecker in the oaks by Azalea Way. This car is the loudest thing on the hill.',
    ],
    cheer: ['That noise was a pileated woodpecker, not a siren. I checked.', 'Quiet, please. The herons.'],
    crash: ['I have documented that. For the record.'],
    thanks: ['Thank you. I will report the hooded mergansers on Lake Washington and one mild whiplash.'],
  },
  {
    label: 'Leschi sailor, wind died', slots: ['sat', 'sun', 'thu'], weight: 1.8,
    profile: {
      look: { outfit: '#2f4f6a', accessory: 'scarf', bg: '#a9c7d0' }, age: [39, 68],
      bios: [
        'Has waited eleven years for a Leschi marina slip. Sails a 26-footer that costs more than his car and moves less.',
        'Races Wednesday nights on the lake. The boat is currently in dry dock; the story of why changes each telling.',
      ],
    },
    from: ['Leschi Marina', 'Leschi Park'], to: ['Hi-Spot Cafe', 'Cafe Flora', 'Madrona Park', 'Madrona Arms'], temperament: { ...THRILL, tipShare: 0.4, stuntComfort: 8, comfortLoss: 0.5 },
    hello: [
      '{place}. The wind died at 3 and so did the crew\'s enthusiasm.',
      '{place}. I have been becalmed off Madison Park for two hours. The beer is buying itself.',
      '{place}. Do not take the boulevard gently. The boat got none.',
    ],
    cheer: ['That is the fastest this car has moved all day. The boat is slower.', 'Tacking would have taken longer.'],
    crash: ['That is a collision. That is also a story for the club.'],
    thanks: ['Thanks. The lake was flat. The beer will be cold, and it will taste like a refund.'],
  },
  {
    label: 'UW robotics student, training the rival', slots: ['mon', 'sat'], weight: 1.8,
    profile: {
      look: { outfit: '#4a5560', accessory: 'hoodie', bg: '#9fb4c7' }, age: [24, 32],
      bios: [
        'Third-year PhD. Her lab\'s robotaxi beats yours in simulation, where both cars are twelve polygons and nothing is raining.',
        'The lab\'s compute grant is funded by a car company that has never made a car. Its safety driver is a sophomore with a clipboard.',
        'Presents at demo day. The demo is a video of the simulation. The simulation is a video of the demo.',
      ],
    },
    from: ['U District', 'University of Washington', 'Husky Stadium'],
    to: ['Fremont Troll', 'Tableau Software', 'Google Fremont', 'Adobe Fremont'],
    temperament: INSIDER,
    hello: [
      '{place}. Our model learned to drive from your clips. We are pretty sure that is legal.',
      '{place}. I have a demo in forty minutes and the sim car is stuck on a cone again.',
      '{place}. My lab is called "Safe Autonomy." The lab downstairs is called "Safer Autonomy."',
    ],
    cheer: ['That is going in the paper. As a limitation.', 'I am labeling that "emergent behavior."', 'Our sim would never.'],
    crash: ['That is a negative result. Negative results are still results.'],
    thanks: ['Thanks. I am citing this ride in the acknowledgements. Or the limitations.'],
  },
  {
    label: 'Fremont tech commuter, badge in hand', slots: ['mon', 'sat', 'thu'], weight: 2.2, comfortRouting: true,
    profile: {
      look: { outfit: '#3d4f63', accessory: 'lanyard', bg: '#f2b33d' }, age: [26, 44],
      bios: [
        'Works at a company that pays for dinner if you stay past seven and has a meditation room nobody can book.',
        'Lives in Wallingford, works in Fremont, drives 1.4 miles. The commute is the only part of the day with a clear objective.',
        'His team\'s OKR is "reduce latency." The latency is the commute. The commute is also the office.',
        'The office has a rooftop, a barista and a mandatory fun committee. The badge opens the door and nothing else.',
      ],
    },
    from: ['Wallingford', 'Fremont', 'U District', 'University Village'],
    to: ['Tableau Software', 'Google Fremont', 'Adobe Fremont', 'Gas Works Park'],
    temperament: { ...COMMUTER, urgency: 1.1 },
    hello: [
      '{place}. If I badge in after nine the coffee machine knows.',
      '{place}. The shuttle was cancelled in 2023. The calendar invite survived. It is still recurring.',
      '{place}. I could walk this in twenty. I am paying to arrive uncreased.',
    ],
    cheer: ['That was faster than the Burke-Gilman.', 'Our platform team would call this "delightful."', 'Please do not put this in the retro.'],
    crash: ['That is a Sev 2. Maybe a Sev 3 if nobody saw.'],
    thanks: ['Thanks. I will expense it. As "team building."'],
  },
  {
    label: 'Husky game-day dad, sailgate', slots: ['sun', 'sat'], weight: 2.4,
    profile: {
      look: { outfit: '#001628', accessory: 'jersey', bg: '#68a2b9' }, age: [38, 62],
      bios: [
        'Parks his boat on Lake Washington for the game, because parking near the stadium is $60 and the boat is already paid for.',
        'Has a purple jacket, a gold jacket and a strong opinion about the 1987 north grandstand.',
        'Season tickets since 1996. The team is 7-4. The tailgate is undefeated.',
      ],
    },
    from: ['University Village', 'U District', 'Wallingford', 'Eastlake'],
    to: ['Husky Stadium', 'Blue Moon Tavern', 'Gas Works Park'],
    temperament: { ...THRILL, tipShare: 0.3, urgency: 1.4 },
    hello: [
      '{place}. Kickoff is in forty and the boat has a better parking spot than I do.',
      '{place}. The stadium is loud because the roof traps it. The roof is also why it rains on us.',
      '{place}. We are not rushing. We are "establishing the run game."',
    ],
    cheer: ['THAT IS A HUSKY FIRST DOWN!', 'Do that again and the whole boat will hear it.', 'Louder than the stadium. Almost.'],
    crash: ['That is a personal foul. On you.'],
    thanks: ['Good ride. Go Dawgs. Also, go find a parking spot.'],
  },
  {
    label: 'Gas Works kite flyer, wind dependent', slots: ['sat', 'sun', 'thu'], weight: 1.6,
    profile: {
      look: { outfit: '#4f5b52', accessory: 'raincoat', bg: '#b8cdb0' }, age: [34, 71],
      bios: [
        'Owns eleven kites and one sincere belief that the Great Mound has the best wind in the city.',
        'Has been flying on the mound since the soil was still being "remediated." The kite has outlived three parks superintendents.',
        'Brings a thermos, a folding chair and a book about wind. The wind is the only thing in the park that is free.',
      ],
    },
    from: ['Gas Works Park', 'Wallingford', 'Fremont'],
    to: ["Dick's Drive-In Wallingford", 'Theo Chocolate', 'Gas Works Park', 'Wallingford'],
    temperament: COMMUTER,
    hello: [
      '{place}. The wind off the lake is doing all the work. Unlike the city.',
      '{place}. If the kite comes down, it is the park\'s fault. The park is capped.',
      '{place}. The mound is 35 feet of old foundations with a sundial on top. It is the most honest hill in Seattle.',
    ],
    cheer: ['That is the fastest this car has moved since the bridge opened.', 'The kite would have loved that.'],
    crash: ['The kite has survived worse. The kite is a professional.'],
    thanks: ['Thanks. If the wind turns, I will be here until dark.'],
  },
  {
    label: 'Wallingford parent, stroller in the trunk', slots: ['mon', 'sat', 'thu'], weight: 2,
    profile: {
      look: { outfit: '#3f5a4a', accessory: 'flannel', bg: '#c9d8c2' }, age: [32, 46],
      bios: [
        'Two kids, one stroller, and a nine-year-old SUV that has never carried anything larger than a stroller.',
        'Moved to Wallingford for the schools, the sidewalks and the Dick\'s. In that order, depending on the day.',
        'Has a strong opinion about the size of cars on 45th, and a car the size of a small room.',
      ],
    },
    from: ['Wallingford', "Dick's Drive-In Wallingford", 'Gas Works Park'],
    to: ['University Village', 'Theo Chocolate', "Dick's Drive-In Wallingford", 'Blue Moon Tavern'],
    temperament: { ...COMMUTER, comfortLoss: 1.2, urgency: 1.3 },
    hello: [
      '{place}. The stroller has a better turning radius than the school pickup line.',
      '{place}. Dick\'s, then the U Village, then home before the toddler figures out what a car is.',
      '{place}. I am not saying the SUV is too big. I am saying the stroller is more aerodynamic.',
    ],
    cheer: ['The kids think this is a spaceship. The kids are not wrong.', 'That was smoother than 45th at 3 PM.'],
    crash: ['That is coming out of the college fund.'],
    thanks: ['Thanks. The stroller is still in the trunk. The children are still in the children.'],
  },
  {
    label: 'Eastlake houseboat, bridge is up', slots: ['mon', 'fri', 'sun', 'thu'], weight: 1.5,
    profile: {
      look: { outfit: '#2f4f6a', accessory: 'raincoat', bg: '#a9c7d0' }, age: [29, 58],
      bios: [
        'Lives on a houseboat on Portage Bay. The moorage costs more than the boat, and the boat costs more than the car, which is a kayak.',
        'Can hear the Montlake Bridge open from the galley. Has learned to schedule everything around a four-minute bridge opening.',
      ],
    },
    from: ['Eastlake', 'Montlake'],
    to: ['Husky Stadium', 'Montlake Bridge', 'Blue Moon Tavern', 'U District'],
    temperament: NERVOUS,
    hello: [
      '{place}. The bridge is up. The bridge is always up. The bridge is a personality.',
      '{place}. I live on the water and I still cannot get across it.',
    ],
    cheer: ['Faster than the bridge. Everything is faster than the bridge.'],
    crash: ['The houseboat insurance does not cover this.'],
    thanks: ['Thanks. If the bridge is still up, I am sleeping in the car. Which is a kayak.'],
  },
  // ---- Across the whole map: homes, transit, offices, stadiums, shows, hospitals, schools ----
  {
    label: 'Going home', slots: ['fri', 'sun', 'sat', 'thu'], weight: 3,
    profile: {
      look: { outfit: '#4a4e69', accessory: 'scarf', bg: '#c9ada7' }, age: [24, 61],
      bios: [
        'Splits a two-bedroom with three people and one landlord LLC. The LLC has never been seen.',
        'Pays $2,450 a month for a home with a 61 Walk Score and a 4% chance of hot water.',
        'Bought a condo in 2021. Has been "underwater" since, which in Seattle is mostly literal.',
      ],
    },
    from: [...BARS, ...SHOWS, ...STAGES, 'Climate Pledge Arena', 'Lumen Field', 'T-Mobile Park', ...STATIONS],
    to: [HOME],
    temperament: { ...NERVOUS, comfortLoss: 1.2, comfortTip: 1.6 },
    hello: ['Home, please. {place}. The one with the recycling bins out.', '{place}. Take me home. Gently. I contain nachos.', '{place}. It\'s the porch with the "No Soliciting" sign and the sticker that says "Hate Has No Home Here."'],
    cheer: ['I would like to arrive alive. That is my only review.', 'Please. I have a dog. The dog has anxiety.'],
    crash: ['That\'s going in my landlord\'s Nextdoor post somehow.'],
    thanks: ['Home. Rent is due on the first. So is the parking. So is the anxiety.'],
  },
  {
    label: 'Afterparty, address in the group chat', slots: ['fri'], weight: 2.4,
    profile: {
      look: { outfit: '#2b2d42', accessory: 'party', bg: '#ef476f' }, age: [22, 33],
      bios: [
        'Product designer by day, DJ by night, unemployed by Q3. Brings a speaker to every party; nobody asks it to play.',
        'Got the address from a friend of a friend of a contractor at Meta. The party is at someone\'s parents\' rental.',
      ],
    },
    from: [...BARS, ...SHOWS, LATE_FOOD[0]],
    to: [HOME],
    temperament: { ...THRILL, tipShare: 0.55, stuntComfort: 10, comfortLoss: 0.4, comfortTip: 0.4 },
    hello: ['The afterparty. {place}. Someone said there\'s a hot tub. Someone always says that.', '{place}. My friend\'s place. Well, my friend\'s friend\'s. They have a ring light.', '{place}. Don\'t ring the bell, the landlord lives upstairs.'],
    cheer: ['SEND IT', 'Put that in the group chat!', 'Robot, you\'re invited.'],
    crash: ['That\'s fine. That\'s content.'],
    thanks: ['Come in! No? Right. You\'re a car. Is the car single?'],
  },
  {
    label: 'Friend\'s place, bringing a casserole', slots: ['sat', 'sun'], weight: 1.8,
    profile: {
      look: { outfit: '#6b8f71', accessory: 'flannel', bg: '#f4e285' }, age: [30, 72],
      bios: [
        'Has lived in Seattle eleven years and has four friends, which locals consider extroverted.',
        'Bringing a casserole to a friend who just got laid off. It is the third casserole this month. The friend group works in tech.',
      ],
    },
    from: [HOME, ...STATIONS],
    to: [HOME],
    temperament: NERVOUS,
    hello: ['My friend\'s place. {place}. The casserole is on my lap and it is hot.', '{place}. We\'ve been meaning to get together since 2019.'],
    cheer: ['The casserole. Think of the casserole.'],
    crash: ['That was a Pyrex. That was my mother\'s Pyrex.'],
    thanks: ['Thank you. We\'ll make plans to make plans.'],
  },
  {
    label: 'Link rider, last mile', slots: ['mon', 'sat', 'sun', 'fri', 'thu'], weight: 2,
    profile: {
      look: { outfit: '#30475e', accessory: 'headphones', bg: '#9ad1d4' }, age: [18, 70],
      bios: [
        'Took a $3 train 14 miles in 28 minutes. This last mile will cost $16 and take as long.',
        'Has an ORCA card, a bike that was stolen and a scooter that was "rebalanced" to a lake.',
      ],
    },
    from: STATIONS,
    to: [HOME, HOME, ...HOSPITALS, ...SCHOOLS, ...TECH],
    temperament: COMMUTER,
    hello: ['{place}. The train was on time. I didn\'t know what to do with that, so here I am.', '{place}. Link goes everywhere except where I live.'],
    cheer: ['That\'s the fastest the last mile has ever gone.', 'Sound Transit could never.'],
    crash: ['Even the bus bridge never did that.'],
    thanks: ['See you at the station. Same time. Same delays.'],
  },
  {
    label: 'Meta engineer, metaverse retired', slots: ['mon'], weight: 2.4, comfortRouting: true,
    profile: {
      look: { outfit: '#1877f2', accessory: 'lanyard', bg: '#dfe9f7' }, age: [26, 42],
      bios: [
        'Spent three years building legs for avatars. The legs shipped; the team didn\'t.',
        'Works on "AI infrastructure," which this quarter means the same job with a new Slack channel.',
      ],
    },
    from: [HOME, ...STATIONS, 'Fremont', 'Wallingford'],
    to: META,
    temperament: COMMUTER,
    hello: ['{place}. Badge in by 10 or my "efficiency" score drops.', '{place}. Year of efficiency, year two. Same desk. Fewer desks.'],
    cheer: ['That\'s more immersive than anything we shipped.', 'Can I get that in VR? Never mind. Don\'t answer.'],
    crash: ['Moving fast. Breaking things. Classic.'],
    thanks: ['Great. Now I get to tell Llama about my morning.'],
  },
  {
    label: 'Googler, campus shuttle cancelled', slots: ['mon', 'sat'], weight: 2,
    profile: {
      look: { outfit: '#34a853', accessory: 'hoodie', bg: '#fbbc05' }, age: [23, 45],
      bios: [
        'Works on a product Google will sunset in 2027. It has 400 million users and a farewell blog post in draft.',
        'The shuttle was cut in a "cost discipline" memo. The memo was 41 slides. The shuttle cost less.',
      ],
    },
    from: [HOME, ...STATIONS, 'U District', 'Capitol Hill Station'],
    to: GOOGLE,
    temperament: { ...COMMUTER, tipShare: 0.2 },
    hello: ['{place}. Free lunch is at 11:30 and I have opinions about it.', '{place}. Twenty percent time is now zero percent time.'],
    cheer: ['I\'m filing a bug. A good bug.', 'That would never pass design review.'],
    crash: ['I\'ll write a postmortem. Blameless. Mostly.'],
    thanks: ['Thanks. I\'ll rate you once the survey I\'m building ships. Then gets cancelled.'],
  },
  {
    label: 'Tech worker, hybrid on a Saturday', slots: ['mon', 'sat'], weight: 1.6, comfortRouting: true,
    profile: {
      look: { outfit: '#3d405b', accessory: 'blazer', bg: '#e0e1dd' }, age: [25, 50],
      bios: [
        'Zillow says their rental is worth 18% more than last year. Their employer is Zillow. Their landlord also checked.',
        'Their badge works at three campuses. Their job is to move a button 4 pixels. It was moved back.',
      ],
    },
    from: [HOME, ...STATIONS, ...TECH],
    to: TECH,
    temperament: INSIDER,
    hello: ['{place}. Offsite. On-site. It\'s a different site.', '{place}. I\'m presenting the roadmap. The roadmap is "AI."'],
    cheer: ['That clip is going in my demo.', 'Edge case. Love an edge case.'],
    crash: ['I\'m going to need you to Slack me the dashcam.'],
    thanks: ['Appreciate you. Let\'s circle back. We won\'t.'],
  },
  {
    label: 'Mariners fan, hope intact', slots: ['sat'], weight: 3,
    profile: {
      look: { outfit: '#0c2c56', accessory: 'jersey', bg: '#005c5c' }, age: [8, 80],
      bios: [
        'Has watched the Mariners since 1977. Has seen them in the playoffs four times, and told people about it about four thousand.',
        'Bought a $14 hot dog and a $65 seat to watch a 2-1 loss in the sun. Calls it the best day of the year.',
      ],
    },
    from: [...BARS, ...STATIONS, HOME, 'Pike Place Market', 'Occidental Square'],
    to: ['T-Mobile Park'],
    temperament: { ...THRILL, tipShare: 0.35, urgency: 1.4 },
    hello: ['T-Mobile Park. First pitch in 15. The ace is starting. Hope is a strategy.', '{place}. This is the year. It\'s been the year since 2001.'],
    cheer: ['SAFE!', 'That was a better slide than anything on the field this season.'],
    crash: ['That\'s an error. Charge it to the driver.'],
    thanks: ['Go M\'s! Wake me when it\'s October.'],
  },
  {
    label: 'Seahawks fan, 12th man, louder than the stadium', slots: ['sun'], weight: 2.6,
    profile: {
      look: { outfit: '#002244', accessory: 'jersey', bg: '#69be28' }, age: [12, 70],
      bios: [
        'Was in the stadium for the Beast Quake and has explained the seismograph reading at every party since 2011.',
        'Paid $340 for parking and a nosebleed. The parking was the better view.',
      ],
    },
    from: [...BARS, ...STATIONS, HOME, 'Pioneer Square Station', 'Occidental Square'],
    to: ['Lumen Field'],
    temperament: { ...THRILL, tipShare: 0.4, urgency: 1.5, stuntComfort: 9 },
    hello: ['Lumen Field. GO HAWKS. Kickoff in 20.', '{place}. We registered on a seismograph once. Let\'s do it again.'],
    cheer: ['BEAST MODE!', 'That\'s a first down, robot!', 'LOUDER!'],
    crash: ['Flag on the play!'],
    thanks: ['GO HAWKS! Your rating is 12 out of 5.'],
  },
  {
    label: 'Starbucks HQ partner, back in SoDo', slots: ['mon'], weight: 1.6, comfortRouting: true,
    profile: {
      look: { outfit: '#00704a', accessory: 'lanyard', bg: '#d4e9e2' }, age: [26, 52],
      bios: [
        'Works on the app that tells baristas how long a drink should take, in a 1912 Sears warehouse with a siren on the clock tower.',
        'Was called back to the Starbucks Center four days a week. Drinks the free coffee to make the commute pay for itself.',
      ],
    },
    from: HOODS, to: ['Starbucks Center'], temperament: COMMUTER,
    hello: ['{place}. The building with the mermaid on the tower. You can\'t miss it; I keep trying.', '{place}, please. My badge only works before 9.'],
    cheer: ['That\'s going in my Q3 "moments of connection."', 'Venti. That was a venti move.'],
    crash: ['Spilled. On the "customer obsessed" lanyard.'],
    thanks: ['Thanks. Name\'s on the cup, if you want to spell it wrong.'],
  },
  {
    label: 'Sounder commuter off the Tacoma train', slots: ['mon'], weight: 1.4,
    profile: {
      look: { outfit: '#4b5a3c', accessory: 'raincoat', bg: '#c9b48a' }, age: [30, 64],
      bios: [
        'Takes the 6:15 Sounder from Tacoma Dome because a two-bedroom up here is $3,400. Spends the 61 minutes answering email for free.',
        'Moved to Puyallup for a yard. Now knows King Street Station\'s clock tower better than the yard.',
      ],
    },
    from: ['King Street Station', 'Union Station'], to: [...DOWNTOWN, ...TECH], temperament: { ...COMMUTER, urgency: 1.3 },
    hello: ['{place}. Train was nine minutes late; I need those nine minutes back.', '{place}. Quickly. The meeting is about punctuality.'],
    cheer: ['Faster than the train, I\'ll give you that.', 'Honestly? Smoother than the BNSF switches.'],
    crash: ['Even the freight trains don\'t do that.'],
    thanks: ['Same time tomorrow. Same delay, probably.'],
  },
  {
    label: 'Dim sum regular, Sunday table for ten', slots: ['sun', 'sat'], weight: 1.8,
    profile: {
      look: { outfit: '#8c2f39', accessory: 'scarf', bg: '#f0d9a8' }, age: [34, 84],
      bios: [
        'Has gone to dim sum in the International District every Sunday since 1983. The carts are gone; the argument over the check is not.',
        'Buys the week\'s groceries at Uwajimaya after brunch. Parks once, walks everywhere, takes a cab home with the rice.',
      ],
    },
    from: [HOME, ...STATIONS, 'Beacon Hill', 'Little Saigon'],
    to: ['Dim Sum King', 'Maneki', 'Tamarind Tree', 'Uwajimaya', 'Hing Hay Park', 'Fuji Bakery', 'Panama Hotel Tea & Coffee', 'Kinokuniya'],
    temperament: NERVOUS,
    hello: ['{place}. My cousins are already holding the table. They will tell everyone I was late.', '{place}, please. Before the egg tarts run out.'],
    cheer: ['Aiya!', 'My grandson drives like that. He is not allowed to drive.'],
    crash: ['The rice is fine. I am not.'],
    thanks: ['Here. Take a bun for later. You look hungry.'],
  },
  {
    label: 'Concertgoer, dressed up for once', slots: ['sun', 'sat'], weight: 2,
    profile: {
      look: { outfit: '#5e3c58', accessory: 'scarf', bg: '#d9c2a7' }, age: [28, 78],
      bios: [
        'Bought the tickets in March, when they were "only" $180. Dynamic pricing found them in April.',
        'Has subscribed to the symphony for 22 years. The seat has gone up 400%; the seat has not.',
      ],
    },
    from: [HOME, ...STATIONS, ...DOWNTOWN],
    to: STAGES,
    temperament: NERVOUS,
    hello: ['{place}. Curtain is at 7:30. We are not latecomers. We are early people who are late.', '{place}. I ironed this. Please drive accordingly.'],
    cheer: ['That was… not in the program.', 'Fortissimo. Unrequested.'],
    crash: ['That was the percussion section. I hope.'],
    thanks: ['Thank you. Phones off, then. Including yours.'],
  },
  {
    label: 'Discharged, ride arranged by the hospital', slots: ['mon', 'sat', 'sun', 'fri'], weight: 1.4,
    profile: {
      look: { outfit: '#8d99ae', accessory: 'hoodie', bg: '#edf2f4' }, age: [19, 88],
      bios: [
        'Two nights for a kidney stone. The bill is $41,000; the insurer has "concerns." So does the kidney.',
        'Was told not to drive for 24 hours. Was not told who would.',
      ],
    },
    from: HOSPITALS,
    to: [HOME],
    temperament: { ...NERVOUS, comfortLoss: 2.4, comfortTip: 2.2 },
    hello: ['Home. {place}. I have staples. Gentle with the staples.', '{place}. The nurse said "no bumps." She looked at you when she said it.'],
    cheer: ['My stitches felt that.'],
    crash: ['I\'m going right back in, aren\'t I.'],
    thanks: ['Thank you. That was the cheapest part of my week.'],
  },
  {
    label: 'Parent, school run, late', slots: ['mon'], weight: 2,
    profile: {
      look: { outfit: '#bc6c25', accessory: 'raincoat', bg: '#fefae0' }, age: [31, 49],
      bios: [
        'Pays more for after-care than for their first apartment. The kid wants to be a robotaxi when they grow up.',
        'The school bus route was cut. The district called it "optimizing." The kid called it "the car."',
      ],
    },
    from: [HOME],
    to: SCHOOLS,
    temperament: { ...NERVOUS, urgency: 1.6 },
    hello: ['{place}. The bell is at 8:55. The kid has a cello. The cello has a seat.', '{place}. Please don\'t teach my child any words.'],
    cheer: ['The kid says "again." The kid does not get a vote.'],
    crash: ['Well, that\'s show-and-tell sorted.'],
    thanks: ['Made it. Tardy slip averted. See you at pickup. Kidding. Unless.'],
  },
  {
    label: 'Picnic, one dry hour forecast', slots: ['sat', 'sun'], weight: 1.6,
    profile: {
      look: { outfit: '#90be6d', accessory: 'sunhat', bg: '#f9c74f' }, age: [22, 66],
      bios: [
        'Checked the radar nine times. The radar says "chance of." It always says "chance of."',
        'Brought a blanket, a speaker and a Bluetooth tracker for the blanket.',
      ],
    },
    from: [HOME, ...STATIONS],
    to: PARKS,
    temperament: { ...COMMUTER, tipShare: 0.25 },
    hello: ['{place}. The sun is out. It will be out for 52 minutes. Go.', '{place}. Picnic. Is it raining? It\'s not raining. Go before it is.'],
    cheer: ['Faster than the cloud cover!', 'Beat the drizzle!'],
    crash: ['The potato salad has been compromised.'],
    thanks: ['Sun! Sun sun sun. Okay, it\'s gone. Thanks anyway.'],
  },
  {
    label: 'Last train, wrong station', slots: ['fri'], weight: 1.6,
    profile: {
      look: { outfit: '#264653', accessory: 'beanie', bg: '#2a9d8f' }, age: [21, 40],
      bios: [
        'Lives in Northgate. The last train leaves at 1 AM. The bar leaves at 2.',
        'Moved here for a job in AI safety. Is mostly worried about whether the train is safe at 12:58.',
      ],
    },
    from: [...BARS, ...SHOWS],
    to: STATIONS,
    temperament: { ...COMMUTER, urgency: 2, stuntComfort: 4, comfortLoss: 0.6 },
    hello: ['{place}. The last train is in nine minutes. I believe in you more than I believe in Link.', '{place}! If I miss it, I\'m paying you to drive to Northgate.'],
    cheer: ['FASTER THAN THE TRAIN!', 'Okay, I respect it.'],
    crash: ['My Clipper card just flew out the window. Wrong city. Still.'],
    thanks: ['Made it! Or it left. Either way, thank you.'],
  },
  {
    label: 'Bar hop, different neighbourhood', slots: ['fri', 'sat'], weight: 2.2,
    profile: {
      look: { outfit: '#9c6644', accessory: 'flannel', bg: '#ddb892' }, age: [24, 45],
      bios: [
        'Has a list of every dive bar in Seattle and a spreadsheet of the ones that closed. The spreadsheet is longer.',
        'Tips 30% because they used to bartend. Rents a room in a house that was a bar in 1972.',
      ],
    },
    from: [...BARS, HOME],
    to: BARS,
    temperament: { ...THRILL, tipShare: 0.45, stuntComfort: 7, comfortLoss: 0.5 },
    hello: ['{place}. Different neighbourhood, same IPA.', '{place}. They have a jukebox that still takes quarters.'],
    cheer: ['That\'s a dive-bar move.', 'Bartender\'s going to hear about this.'],
    crash: ['Put it on my tab.'],
    thanks: ['Cheers. I\'d buy you one but you\'re working. You\'re always working.'],
  },
];

/** Share of the fare (fare + speed bonus) that reaches the driver; tips and bounties are kept in full. */
export const DRIVER_CUT = 0.32;
/** Ratings below this get you "retrained." */
export const RETRAIN_RATING = 4.6;

/**
 * What the shift costs the driver, billed on the shift statement. Tuned so a typical shift nets
 * below Seattle's minimum wage and only a great one clears it: that's the point.
 */
export const DRIVER_COSTS = {
  /** Vehicle lease, $ per hour on the shift clock. */
  LEASE_PER_HOUR: 13,
  /** Commercial rideshare insurance, $ per hour. */
  INSURANCE_PER_HOUR: 4.5,
  /** Fast charging, $ per km driven. */
  CHARGING_PER_KM: 0.3,
  /** Boost drains the pack: $ per second of boost. */
  CHARGING_PER_BOOST_SECOND: 0.6,
  /** Cleaning fee when a ride ends with the rider's comfort below CLEANING_COMFORT. */
  CLEANING_FEE: 18,
  CLEANING_COMFORT: 45,
  /** Body work, $ per m/s of crash impact. */
  DAMAGE_PER_IMPACT: 3,
  /** A tow out of the bay or a lake, with the water-ingress inspection: $, on the damage bill. */
  TOW_FEE: 60,
  /**
   * Licence strikes: each time someone has to jump clear of a taxi that would have hit them in a
   * crosswalk or on a sidewalk or plaza. Each strike in a shift costs the next amount here, taken
   * from your cut on the spot (0: the first is a warning); past the end, the last one.
   */
  STRIKE_FINES: [0, 25, 50, 100] as readonly number[],
  /** From this strike in a shift on (the third fined one), dispatch pauses for a retraining module. */
  RETRAINING_STRIKE: 4,
  RETRAINING_SECONDS: 20,
};
/** Seattle's minimum wage in 2026 ($/h); the shift statement compares your take-home to it. */
export const SEATTLE_MINIMUM_WAGE = 21.3;

/**
 * SeaTaxi's autonomy, persisted across shifts. Every bounty dollar closes a fixed share of the
 * gap to 100%, so it climbs fast at first and then forever approaches full autonomy without
 * reaching it (~1 point for a $40 shift at the start, ~50 shifts to 90%).
 */
const AUTONOMY_KEY = 'seataxi.autonomy';
const AUTONOMY_START = 61.3;
const AUTONOMY_GAP_PER_DOLLAR = 0.00065;

/** Corporate memos as autonomy climbs: each one trims the bounty rate a little further. */
export const AUTONOMY_MILESTONES: { at: number; rate: number; memo: string }[] = [
  { at: 65, rate: 0.9, memo: 'Memo: SeaTaxi passed 65% autonomy! To celebrate, bounty rates are adjusted 10% downward. The adjustment is also autonomous.' },
  { at: 70, rate: 0.9, memo: 'Memo: 70% autonomous. Safety drivers are now "Autonomy Assurance Associates." Same pay, longer title, 10% fewer bounties.' },
  { at: 75, rate: 0.85, memo: 'Memo: 75%. Clips are now "expected footage." Bounties have been expected downward.' },
  { at: 80, rate: 0.9, memo: 'Memo: 80%. Remote assistance has moved into your car to save on rent. Bounties adjusted for the new office.' },
  { at: 90, rate: 0.9, memo: 'Memo: 90%. Full autonomy expected next quarter.' },
  { at: 95, rate: 0.9, memo: 'Memo: 95%. Full autonomy expected next quarter.' },
  { at: 99, rate: 0.9, memo: 'Memo: 99%. Full autonomy expected next quarter. Please train your replacement. You are doing so now.' },
];

export function loadAutonomy(): number {
  const v = Number(localStorage.getItem(AUTONOMY_KEY));
  return Number.isFinite(v) && v > 0 ? v : AUTONOMY_START;
}

/** What a bounty dollar is worth now, after every memo already sent. */
export function bountyRate(autonomy: number): number {
  return AUTONOMY_MILESTONES.reduce((rate, m) => (autonomy >= m.at ? rate * m.rate : rate), 1);
}

export function saveAutonomy(bounties: number): { before: number; after: number; memos: string[] } {
  const before = loadAutonomy();
  const after = 100 - (100 - before) * Math.exp(-bounties * AUTONOMY_GAP_PER_DOLLAR);
  localStorage.setItem(AUTONOMY_KEY, after.toFixed(4));
  const memos = AUTONOMY_MILESTONES.filter((m) => before < m.at && after >= m.at).map((m) => m.memo);
  return { before, after, memos };
}

/**
 * A promotion's share of the remaining gap to 100% autonomy: the data that earned it goes into the
 * fleet in one go. The last promotion closes the gap entirely.
 */
const PROMOTION_GAP = 0.1;

/** Autonomy after a promotion (see CAREER_TIERS): 100% at the final tier. */
export function promoteAutonomy(final: boolean): { before: number; after: number; memos: string[] } {
  const before = loadAutonomy();
  const after = final ? 100 : 100 - (100 - before) * (1 - PROMOTION_GAP);
  localStorage.setItem(AUTONOMY_KEY, after.toFixed(4));
  const memos = AUTONOMY_MILESTONES.filter((m) => before < m.at && after >= m.at).map((m) => m.memo);
  return { before, after, memos };
}

/*
 * The career (career.ts): a driver file that persists across shifts. Contribution (take-home plus
 * training data, a little extra for a clean shift) climbs a ladder of partner tiers; each
 * promotion is a memo, unlocks something small, and hands your data to the fleet.
 */

export type UnlockId = 'horn' | 'livery-heritage' | 'priority' | 'radio' | 'livery-night' | 'override' | 'livery-emeritus';
export type LiveryId = 'fleet' | 'heritage' | 'night' | 'emeritus';

/**
 * What a promotion unlocks. Perks change play, so the daily shift, its board and the challenges
 * leave them at home; cosmetics come everywhere.
 */
export const UNLOCKS: Record<UnlockId, { name: string; what: string; perk: boolean }> = {
  horn: { name: 'Horn', what: 'H honks. The fleet has never honked; riders will assume a malfunction.', perk: false },
  'livery-heritage': { name: 'Heritage Yellow livery', what: 'The colour cabs were when they had drivers. Focus groups called it "reassuring."', perk: false },
  priority: { name: 'Priority dispatch', what: 'Riders wait 25% longer for you before they cancel.', perk: true },
  radio: { name: 'Partner channel', what: 'Extra dispatch radio, for partners. Things get announced here before they happen to you.', perk: false },
  'livery-night': { name: 'Night Shift livery', what: 'Charcoal with an amber stripe. Harder for the cameras to see. The cameras have been told.', perk: false },
  override: { name: 'Override pre-charge', what: 'Every shift starts with a full Override meter instead of half: one more boost before the first clip.', perk: true },
  'livery-emeritus': { name: 'Emeritus Gold livery', what: 'Gold paint on a car that no longer needs you.', perk: false },
};

/** Taxi paint: the body (white on the fleet car), the side stripe and the wordmark. */
export const LIVERIES: Record<LiveryId, { name: string; body: string; stripe: string; word: string; unlock: UnlockId | null }> = {
  fleet: { name: 'Fleet White', body: '#f7f8f8', stripe: '#1fb5a8', word: '#1fb5a8', unlock: null },
  heritage: { name: 'Heritage Yellow', body: '#f2bf1d', stripe: '#1e2328', word: '#1e2328', unlock: 'livery-heritage' },
  night: { name: 'Night Shift', body: '#2b2e34', stripe: '#ff9a1f', word: '#ff9a1f', unlock: 'livery-night' },
  emeritus: { name: 'Emeritus Gold', body: '#c9a23a', stripe: '#f7f8f8', word: '#fbf3d5', unlock: 'livery-emeritus' },
};

export interface CareerTier {
  name: string;
  /** Lifetime contribution that reaches this tier. */
  at: number;
  /** The promotion memo (empty for the first tier: nobody promotes you to provisional). */
  memo: string;
  unlocks: UnlockId[];
}

/**
 * The ladder. An average shift contributes about 60 (some $40 take-home plus $20 of training data;
 * the statement's bronze tier is $28 take-home, gold $85), so: Partner during or right after the
 * first shift, then about 5, 12, 22 and 33 shifts in.
 */
export const CAREER_TIERS: CareerTier[] = [
  { name: 'Provisional Partner', at: 0, memo: '', unlocks: [] },
  {
    name: 'Partner', at: 40, unlocks: ['horn', 'livery-heritage'],
    memo: 'Congratulations: "Provisional" has been removed from your title. It has been added to your employment status. Your first shift of training data is already in the fleet, which now honks less than you do. Here is a horn.',
  },
  {
    name: 'Preferred Partner', at: 300, unlocks: ['priority'],
    memo: 'You are now a Preferred Partner. Dispatch tells riders a "preferred partner" is coming, so they wait a little longer. Nobody has asked what you are preferred to. The fleet now merges the way you merge.',
  },
  {
    name: 'Senior Partner', at: 750, unlocks: ['radio', 'livery-night'],
    memo: 'Senior Partner. Seniority at SeaTaxi is measured in terabytes, and yours now steers a share of the fleet\'s left turns on Denny. You have been added to the partner channel and issued a darker car for the night shift you are already working.',
  },
  {
    name: 'Distinguished Partner', at: 1300, unlocks: ['override'],
    memo: 'Distinguished Partner. The fleet now drives like you on Pike and Pine, which legal has asked us to stop saying. Your Override meter starts every shift full: we would like more of the footage where you use it.',
  },
  {
    name: 'Partner Emeritus', at: 2000, unlocks: ['livery-emeritus'],
    memo: 'Full autonomy reached. Your data has trained your replacement, and it is ready. Thank you. As Partner Emeritus you may keep driving: the insurers want a human on file, and the lease runs to the end of the year. First, please watch your replacement take the car once around the block. It learned from you.',
  },
];

/** The partner channel's radio lines (the 'radio' unlock), mixed in with dispatch. */
export const PARTNER_RADIO = [
  'Partner channel: the robotaxi that replaces you will also be called a partner. Partners are like that.',
  'Partner channel: your driving style has been licensed to a fleet in Phoenix. Royalties: exposure.',
  'Partner channel: please stop thanking riders. The model has started doing it and it unsettles them.',
  'Partner channel: the quarterly all-hands is a podcast. You are mentioned at 41:12, as "edge cases."',
  'Partner channel: a partner in Ballard asked what "emeritus" pays. The answer is in the handbook, in the part that was removed.',
  'Partner channel: the fleet now pauses at yellow lights the way you do. Riders have filed it under "personality."',
  'Partner channel: remember, a promotion is just the fleet saying thank you, in autonomy.',
];

/** On the radio once the fleet runs itself. */
export const FULL_AUTONOMY_RADIO = 'SeaTaxi autonomy: 100%. You are still here. So is the lease.';

/*
 * The daily shift (daily.ts): one seeded shift per Seattle calendar day, the same for everyone.
 * The date picks a start place, a slot, the weather and a theme from these lists.
 */

/** Where a daily shift starts: a map place (its street node) and what the menu calls it. */
export interface DailyStart { place: string; label: string }

/** Recognisable starts spread over the map; names missing from the built map are skipped. */
export const DAILY_STARTS: DailyStart[] = [
  { place: 'Cal Anderson Park', label: 'Cal Anderson, Pike/Pine' },
  { place: 'Pike Place Market', label: 'Pike Place Market' },
  { place: 'Pioneer Square Station', label: 'Pioneer Square' },
  { place: 'Westlake Center', label: 'Westlake' },
  { place: 'Space Needle', label: 'Seattle Center' },
  { place: 'Fremont Troll', label: 'Fremont' },
  { place: 'U District Station', label: 'U District' },
  { place: 'Capitol Hill Station', label: 'Capitol Hill Station' },
  { place: 'Madrona Park', label: 'Madrona' },
  { place: 'MOHAI', label: 'South Lake Union' },
  { place: "Dick's Drive-In Queen Anne", label: 'Queen Anne' },
  { place: 'Chinatown-ID Station', label: 'Chinatown-International District' },
  { place: 'T-Mobile Park', label: 'SoDo' },
  { place: 'Gas Works Park', label: 'Wallingford, Gas Works' },
];

/** The day's sky; Seattle's range, mostly grey. `weight` is how often it comes up. */
export interface DailyWeather { label: string; rain: number; overcast: number; weight: number }

// Clear days come up about as often as the rain: the mountain is out on two shifts in five.
export const DAILY_WEATHER: DailyWeather[] = [
  { label: 'Drizzle. Locals call it "not raining."', rain: 0.35, overcast: 0.75, weight: 2.2 },
  { label: 'Atmospheric river. The wipers have opinions.', rain: 1, overcast: 1, weight: 0.8 },
  { label: 'Showers, then more showers.', rain: 0.6, overcast: 0.9, weight: 1.5 },
  { label: 'Marine layer. Burning off any minute now, since 9 AM.', rain: 0.05, overcast: 0.85, weight: 1.5 },
  { label: 'Sunbreak. Everyone is outside, briefly.', rain: 0, overcast: 0.25, weight: 2 },
  { label: 'Clear and cold. The mountain is out.', rain: 0, overcast: 0.08, weight: 2.5 },
];

/**
 * A theme of the day: one line for the menu and the dispatch radio, and how it tilts the rider
 * mix (scenario label -> weight multiplier; riders not named keep their weight). `weight` is how
 * often it comes up (default 1).
 */
export interface DailyTheme { line: string; boost: Record<string, number>; weight?: number }

export const DAILY_THEMES: DailyTheme[] = [
  {
    line: "Tech layoffs: everyone's going home early.",
    boost: { 'Laid-off engineer, returning a laptop': 5, 'Going home': 3, 'Tech worker, hybrid on a Saturday': 0.3, 'Amazon PM, RTO day': 0.5 },
  },
  {
    line: 'Return-to-office memo went out overnight. Badges are being swiped in anger.',
    boost: { 'Amazon PM, RTO day': 3, 'Meta engineer, metaverse retired': 3, 'Googler, campus shuttle cancelled': 3, 'Fremont tech commuter, badge in hand': 3, 'Tech worker, hybrid on a Saturday': 2 },
  },
  {
    line: 'Link is single-tracking again. The bus bridge is you.',
    boost: { 'Link rider, bus-bridge refugee': 5, 'Link rider, last mile': 3, 'Last train, wrong station': 3 },
  },
  {
    line: 'Hospital shift change: scrubs on every corner, nobody has slept.',
    boost: { 'Night-shift nurse': 5, 'Discharged, ride arranged by the hospital': 3 },
  },
  {
    line: 'Game day. Every jersey in the city wants a ride to the same block.',
    boost: { 'Mariners fan, hope intact': 3, 'Seahawks fan, 12th man, louder than the stadium': 3, 'Kraken fan': 3, 'Husky game-day dad, sailgate': 3 },
  },
  {
    line: 'AI summit at the convention center. Every founder needs a ride and an audience.',
    boost: { 'AI founder': 5, 'UW robotics student, training the rival': 2.5, 'Bellevue tech bro, out of range': 2.5, 'Meta engineer, metaverse retired': 1.5 },
  },
  {
    line: 'The bridges are up. Fremont, University, Montlake: all of them, all day.',
    boost: { 'Eastlake houseboat, bridge is up': 5, 'Fremont tech commuter, badge in hand': 2, 'UW grad student, defense at 3': 2, 'Wallingford parent, stroller in the trunk': 2 },
  },
  {
    line: 'Lifers day: everyone remembers when this was all parking lots.',
    boost: { 'Seattle lifer': 5, 'Central District church elder': 3, 'Beacon Hill homeowner, priced in': 3, 'Bookseller, closing shift': 2 },
  },
  {
    line: 'Every marquee is lit. Doors at 8, which means 9.',
    boost: { 'Going to a show': 3, 'Concertgoer, dressed up for once': 3, 'Symphony subscriber': 3, 'Bar hop, different neighbourhood': 2 },
  },
  {
    line: 'Budget vote at City Hall. The dais is in a hurry and expensing it.',
    boost: { 'City Council member': 6, 'Seattle lifer': 2, 'Beacon Hill homeowner, priced in': 2 },
  },
  {
    line: 'Move-in weekend at UW. Minivans, mini-fridges, mini-crises.',
    boost: { 'Campus tour parent': 5, 'UW grad student, defense at 3': 2, 'UW robotics student, training the rival': 2, 'Husky game-day dad, sailgate': 2 },
  },
  {
    line: 'One dry hour in the forecast. The whole city has a picnic plan.',
    boost: { 'Picnic, one dry hour forecast': 5, 'Gas Works kite flyer, wind dependent': 3, 'Leschi sailor, wind died': 3, 'Arboretum birder, five-hour stakeout': 2 },
  },
  {
    line: 'Influencer week: every corner is content, every ride is a reel.',
    boost: { 'Influencer, live': 5, 'First robotaxi ride': 3, 'Cruise-ship tourists': 2 },
  },
  {
    line: 'Ordinary day. SeaTaxi calls it "steady-state demand." You call it Tuesday.',
    boost: {}, weight: 0.3,
  },
];
