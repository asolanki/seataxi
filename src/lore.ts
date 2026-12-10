/**
 * SeaTaxi's world. SeaTaxi is sold as fully autonomous; it is actually you, a human contractor
 * paid per clip of training data to teach the model that will replace you. Riders don't know (or
 * pretend not to).
 *
 * A shift happens at one time slot (Monday commute, Saturday tourists, Friday night on Capitol
 * Hill, Sunday game night, Thursday sunset). The slot sets the hour, the traffic and who is out on
 * the sidewalks; dispatch chatters at you the whole time.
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

/** Who rides: a few words and one line (`{place}` is the destination). */
export interface Rider {
  who: string;
  look: Look;
  /** Places this kind of rider goes; empty: anywhere (the riders dispatch falls back to). */
  to: readonly string[];
  line: string;
}

/** A generated home address ("1418 E Thomas St"; never "5th Avenue Theatre"): not a destination. */
export const isHome = (name: string) => /^\d+[A-Z]? /.test(name);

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
  "Linda's Tavern", 'Comet Tavern', 'Wildrose', 'Unicorn', 'Pony', 'Canon', 'Six Arms', 'Elysian Brewing', "Shorty's", 'Rob Roy', 'Bathtub Gin & Co.',
  "Merchant's Cafe", "Doc Maynard's", 'The Central Saloon', 'Lowrider Brewing', 'Elysian Fields', 'Sluggers', 'Hooverville', 'Fast Fashion Brewing',
  'Flatstick Pub', 'McMenamins Queen Anne', 'Eastlake Zoo Tavern', 'The Roanoke', 'Fremont Brewing', 'George & Dragon Pub', 'Schilling Cider House',
  "Murphy's Pub", "Al's Tavern", 'Blue Moon Tavern', 'College Inn Pub', 'Big Time Brewery', 'The Mountaineering Club', 'Twilight Exit',
  "Chuck's Hop Shop", 'The Neighbor Lady', 'Madrona Arms', 'Bottlehouse', 'Standard Brewing',
];
/** Rock rooms and clubs; and the seated halls. */
const SHOWS = ['Neumos', 'The Showbox', 'The Crocodile', 'Chop Suey', 'El Corazón', 'Q Nightclub', 'Kremwerk', 'The Vera Project', 'Showbox SoDo', 'WaMu Theater'];
const STAGES = ['Benaroya Hall', 'McCaw Hall', 'Paramount Theatre', 'Moore Theatre', '5th Avenue Theatre', 'Neptune Theatre', 'Jazz Alley', 'The Triple Door'];
const TECH = [
  'Amazon Day 1', 'Amazon Spheres', 'Meta Dexter Station', 'Meta Westlake', 'Google South Lake Union', 'Google Fremont', 'Tableau Software',
  'Adobe Fremont', 'Zillow HQ', 'Ai2', 'Allen Institute', 'Avalara',
];
const HOSPITALS = ['Harborview', 'Swedish First Hill', 'Swedish Cherry Hill', 'Virginia Mason', 'Kaiser Capitol Hill', 'UW Medical Center'];
const PARKS = [
  'Cal Anderson Park', 'Volunteer Park', 'Gas Works Park', 'Denny Park', 'Olympic Sculpture Park', 'Waterfront Park', 'Freeway Park',
  'Louisa Boren Park', 'Interlaken Park', 'Montlake Playfield', 'Madrona Park', 'Leschi Park', 'Victor Steinbrueck Park', 'Pier 62',
  'Hing Hay Park', 'Jose Rizal Park', 'Jimi Hendrix Park',
];
/** The three Dick's Drive-Ins on the map: Wallingford (1954), Broadway (1955), Queen Anne (1974). */
const DICKS = ["Dick's Drive-In Broadway", "Dick's Drive-In Wallingford", "Dick's Drive-In Queen Anne"];

const look = (outfit: string, accessory: Look['accessory'], bg: string): Look => ({ outfit, accessory, bg });

/** Riders: dispatch picks the destination by ride length, then someone who would go there. */
export const RIDERS: Rider[] = [
  { who: 'Amazon PM, RTO day', look: look('#3d4f63', 'lanyard', '#f2b33d'), to: ['Amazon Day 1', 'Amazon Spheres'], line: '{place}. If I don\'t badge in by 9, my manager gets a Slack about it.' },
  { who: 'Laid-off engineer', look: look('#4a5560', 'hoodie', '#9fb4c7'), to: ['Amazon Spheres', 'Amazon Day 1', 'Meta Westlake'], line: '{place}. Returning my laptop. I trained the model that drives this car, you know.' },
  { who: 'Night-shift nurse', look: look('#3a7fa0', 'scrubs', '#c7e3e0'), to: HOSPITALS, line: '{place}. Twelve-hour shift. Please drive like I\'m the patient.' },
  { who: 'Ferry commuter, late', look: look('#2f5d50', 'raincoat', '#a9c4d6'), to: ['Colman Dock'], line: '{place}, fast. The boat to Bainbridge leaves without me in eight minutes.' },
  { who: 'Link rider, bus bridge', look: look('#55606b', 'headphones', '#b9d3a6'), to: STATIONS, line: 'Train\'s down between Capitol Hill and Westlake. {place}. Please.' },
  { who: 'AI founder', look: look('#2e3440', 'vest', '#e8e2d0'), to: ['Convention Center Summit', 'Convention Center Arch', 'Starbucks Reserve Roastery'], line: '{place}. Quick question: how much for your edge cases? Like, all of them.' },
  { who: 'Cruise-ship tourist', look: look('#f0e6d2', 'sunhat', '#9fd0e8'), to: SIGHTS, line: '{place}! Is that where they throw the fish?' },
  { who: 'Influencer, live', look: look('#f08ab0', 'phone', '#ffd6e5'), to: SIGHTS, line: '{place}. Go fast, I\'m live. Say hi to 212 people.' },
  { who: 'Going to a show', look: look('#1d1f24', 'beanie', '#7d6ac2'), to: SHOWS, line: '{place}. Doors at 9, I\'m already late, the opener is my roommate.' },
  { who: 'Dressed up for once', look: look('#5e3c58', 'scarf', '#d9c2a7'), to: STAGES, line: '{place}. Curtain is at 7:30. I ironed this. Please drive accordingly.' },
  { who: 'Last call, Dick\'s run', look: look('#6a4fa3', 'party', '#ff9f6b'), to: [...DICKS, "Ezell's Famous Chicken"], line: '{place}. Deluxe. Fries. Shake. Go go go before it closes.' },
  { who: 'Dick\'s pilgrim', look: look('#e2672a', 'raincoat', '#f2c230'), to: DICKS, line: '{place}. A coworker said it\'s the real Seattle. The coworker lives in Bothell.' },
  { who: 'Kraken fan', look: look('#001628', 'jersey', '#68a2b9'), to: ['Climate Pledge Arena'], line: '{place}. Puck drops in 10. Release the Kraken!' },
  { who: 'Mariners fan, hope intact', look: look('#0c2c56', 'jersey', '#005c5c'), to: ['T-Mobile Park'], line: '{place}. This is the year. It\'s been the year since 2001.' },
  { who: 'Seahawks fan', look: look('#002244', 'jersey', '#69be28'), to: ['Lumen Field'], line: '{place}. GO HAWKS. Kickoff in 20.' },
  { who: 'Husky game-day dad', look: look('#001628', 'jersey', '#68a2b9'), to: ['Husky Stadium', 'University of Washington'], line: '{place}. The boat\'s already tailgating. Sailgating. Whatever.' },
  { who: 'Symphony subscriber', look: look('#2b2b33', 'scarf', '#d9c7a0'), to: ['Benaroya Hall', 'McCaw Hall'], line: '{place}, and if you could keep it andante.' },
  { who: 'Seattle lifer', look: look('#8a3b2e', 'flannel', '#b7b49a'), to: ['KEXP', 'MoPOP', 'Elliott Bay Book Company', 'Smith Tower'], line: '{place}. You know this used to be all record stores?' },
  { who: 'City Council member', look: look('#2c3e5a', 'blazer', '#d6dbe3'), to: ['City Hall'], line: '{place}. Ribbon-cutting for a bike lane we just removed.' },
  { who: 'Mercer Island PM', look: look('#3d4f63', 'lanyard', '#f2b33d'), to: ['Mercer Island', 'Kirkland Marina Park'], line: '{place}. The floating bridge. I trust it more than my stock.' },
  { who: 'UW grad student', look: look('#4a5560', 'hoodie', '#9fb4c7'), to: ['University of Washington', 'U District Station', 'UW Station'], line: '{place}. Defense at 3. My committee has never been on time either.' },
  { who: 'Church elder', look: look('#4a3b5c', 'sunhat', '#e6c9a8'), to: ["Ezell's Famous Chicken", 'Garfield High School', 'Pratt Park'], line: '{place}. I\'ve lived here since before there was a latte on every corner.' },
  { who: 'Madrona dad', look: look('#3f5a4a', 'flannel', '#c9d8c2'), to: ['Japanese Garden', 'Washington Park Arboretum', 'Cafe Flora', "Molly Moon's Ice Cream"], line: '{place}. The cargo bike is in the trunk. Don\'t ask.' },
  { who: 'Arboretum birder', look: look('#4f5b52', 'raincoat', '#b8cdb0'), to: ['Washington Park Arboretum', 'Japanese Garden'], line: '{place}. Five-hour stakeout. The heron knows I\'m coming.' },
  { who: 'Leschi sailor, wind died', look: look('#2f4f6a', 'scarf', '#a9c7d0'), to: ['Leschi Marina', 'Leschi Park', 'Madrona Park'], line: '{place}. No wind on the lake. You\'ll have to do.' },
  { who: 'Kite flyer', look: look('#4f5b52', 'raincoat', '#b8cdb0'), to: ['Gas Works Park'], line: '{place}. Fifteen knots out of the south. Go before it drops.' },
  { who: 'Fremont tech commuter', look: look('#3d4f63', 'lanyard', '#f2b33d'), to: ['Google Fremont', 'Adobe Fremont', 'Tableau Software'], line: '{place}. The bridge was up. The standup was not.' },
  { who: 'Meta engineer', look: look('#1877f2', 'lanyard', '#dfe9f7'), to: ['Meta Dexter Station', 'Meta Westlake'], line: '{place}. Year of efficiency, year two. Same desk. Fewer desks.' },
  { who: 'Googler', look: look('#34a853', 'hoodie', '#fbbc05'), to: ['Google South Lake Union', 'Google Fremont'], line: '{place}. Twenty percent time is now zero percent time.' },
  { who: 'Tech worker, offsite', look: look('#3d405b', 'blazer', '#e0e1dd'), to: TECH, line: '{place}. I\'m presenting the roadmap. The roadmap is "AI."' },
  { who: 'Starbucks HQ partner', look: look('#00704a', 'lanyard', '#d4e9e2'), to: ['Starbucks Center'], line: '{place}. The building with the mermaid on the tower. My badge only works before 9.' },
  { who: 'Dim sum regular', look: look('#8c2f39', 'scarf', '#f0d9a8'), to: ['Dim Sum King', 'Uwajimaya', 'Hing Hay Park', 'Tamarind Tree', 'Maneki'], line: '{place}, please. Before the egg tarts run out.' },
  { who: 'Bar hop', look: look('#9c6644', 'flannel', '#ddb892'), to: BARS, line: '{place}. Different neighbourhood, same IPA.' },
  { who: 'Last train, wrong station', look: look('#264653', 'beanie', '#2a9d8f'), to: STATIONS, line: '{place}. The last train is in nine minutes. I believe in you more than I believe in Link.' },
  { who: 'Picnic, one dry hour', look: look('#90be6d', 'sunhat', '#f9c74f'), to: PARKS, line: '{place}. The sun is out. It will be out for 52 minutes. Go.' },
  { who: 'Sunset chaser', look: look('#d9822b', 'scarf', '#ffd9a8'), to: ['Olympic Sculpture Park', 'Victor Steinbrueck Park', 'Pier 62', 'Waterfront Park', 'Gas Works Park', 'Jose Rizal Park', 'Volunteer Park Water Tower', 'Space Needle'], line: '{place}. Golden hour is a deadline. Drive like it.' },
  { who: 'Bookseller, off shift', look: look('#4a3b30', 'flannel', '#e2d3b8'), to: ["Ada's Technical Books", 'Elliott Bay Book Company', "Molly Moon's Ice Cream"], line: '{place}. I sell books all day. Drive me like a thriller.' },
  { who: 'First robotaxi ride', look: look('#4f7a5a', 'raincoat', '#e9e1c8'), to: [], line: 'Is this the self-driving one? {place}, please. Gently.' },
  { who: 'Visitor, damp', look: look('#f0e6d2', 'sunhat', '#9fd0e8'), to: [], line: '{place}. Is it always this… moist?' },
  { who: 'Running late', look: look('#30475e', 'headphones', '#9ad1d4'), to: [], line: '{place}. I told them I was five minutes away. I was not.' },
  { who: 'Gig driver, off the clock', look: look('#bc6c25', 'raincoat', '#fefae0'), to: [], line: '{place}. I drive for the other app. Show me how a human does it.' },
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
  priority: { name: 'Priority dispatch', what: 'Riders give you 25% longer to get them there.', perk: true },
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
 * The date picks a start (starts.ts), a slot, the weather and a theme from these lists.
 */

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
 * A theme of the day: one line for the menu and the dispatch radio, and the places riders ask
 * for more often today. `weight` is how often it comes up (default 1).
 */
export interface DailyTheme { line: string; to: readonly string[]; weight?: number }

export const DAILY_THEMES: DailyTheme[] = [
  { line: 'Tech layoffs: laptops are going back to every campus in town.', to: TECH },
  { line: 'Return-to-office memo went out overnight. Badges are being swiped in anger.', to: [...TECH, 'Starbucks Center'] },
  { line: 'Link is single-tracking again. The bus bridge is you.', to: STATIONS },
  { line: 'Hospital shift change: scrubs on every corner, nobody has slept.', to: HOSPITALS },
  { line: 'Game day. Every jersey in the city wants a ride to the same block.', to: ['Lumen Field', 'T-Mobile Park', 'Climate Pledge Arena', 'Husky Stadium'] },
  { line: 'AI summit at the convention center. Every founder needs a ride and an audience.', to: ['Convention Center Summit', 'Convention Center Arch'] },
  { line: 'Lifers day: everyone remembers when this was all parking lots.', to: ['KEXP', 'MoPOP', 'Elliott Bay Book Company', 'Smith Tower', 'Pike Place Market'] },
  { line: 'Every marquee is lit. Doors at 8, which means 9.', to: [...SHOWS, ...STAGES] },
  { line: 'Budget vote at City Hall. The dais is in a hurry and expensing it.', to: ['City Hall'] },
  { line: 'Move-in weekend at UW. Minivans, mini-fridges, mini-crises.', to: ['University of Washington', 'U District Station', 'UW Station', 'Husky Stadium'] },
  { line: 'One dry hour in the forecast. The whole city has a picnic plan.', to: PARKS },
  { line: 'Influencer week: every corner is content, every ride is a reel.', to: SIGHTS },
  { line: 'Last call is early tonight. Every bar is emptying at once.', to: [...BARS, ...DICKS] },
  { line: 'Ordinary day. SeaTaxi calls it "steady-state demand." You call it Tuesday.', to: [], weight: 0.3 },
];
