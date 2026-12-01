// 654 Global Airport Crew Pickup Guide — structured data.
//
// Source: references/654global-airport-pickup-guide-v2.md (Telnyx AI Agent –
// Airport Pickup Guide, from the Airline Dispatch Manual, Airport Pickup tab,
// last edited Nov 13, 2026 · @Cohen). This supersedes the Nov 11, 2026 PDF
// (references/ Airport Crew Pickup Guide.pdf, kept for history).
//
// All pickup text is verbatim from the guide; nothing is invented. Fields the
// guide does not define (e.g. addresses it omits, GEG's time zone) are left
// undefined or explicitly flagged — never guessed.
//
// Standard rules (guide):
//   - Airport wait: 40 minutes after gate arrival, unless an airport lists an
//     exception (DTW: 45 min; CLT Etihad crews: 60 min, confirmed Nov 16).
//   - Hotel wait: 15 minutes past the scheduled pickup time (hotel side);
//     the driver meets the crew at the hotel's front entrance.
//   - Staging airports (marked "Staging: Yes") follow the staging procedure:
//     the driver waits in the designated staging area (typically 3 to 5
//     minutes away), the crew confirms they are physically at the pickup
//     spot, and only then does dispatch release the driver. Unnecessary
//     circling can result in extra airport charges.
//   - DEN is NOT a staging lot: it is call-ahead (see the airport entry).
//   - Time zones: dispatch operates on Central time; each airport's local
//     time zone is listed. GEG's time zone is not stated in the manual
//     (source issue — flagged, not guessed). Customer confirmed Nov 17 that
//     the standard 40-minute wait applies after GATE arrival at every market,
//     including GEG.

export interface AirlinePickupInstruction {
  /** Match keys for airline lookups (e.g. ["Delta"], ["Italian"]). */
  matchKeys: string[];
  /** Display label exactly as the guide words it. */
  label: string;
  instruction: string;
}

export interface WaitException {
  /** Match keys for airline lookups, or ["all"] for airport-wide exceptions. */
  matchKeys: string[];
  appliesTo: string;
  minutes: number;
}

export interface PassengerTypeNote {
  for: string;
  instruction: string;
}

export interface StagingInfo {
  /** Where the driver waits, verbatim from the guide. */
  area: string;
  /** The guide's staging note for this airport, verbatim. */
  note: string;
  /**
   * What the agent says once the crew has CONFIRMED they are curbside,
   * verbatim from the guide (falls back to the generic staging line).
   * Surfaced to the tool only while CURBSIDE_RELEASE_LIVE is true.
   */
  arrivalSay?: string;
}

export interface CallAheadInfo {
  /**
   * Guide-verbatim internal rule for call-ahead markets (DEN): dispatch
   * alerts the driver when the crew calls for directions, rather than
   * staging in a lot.
   */
  note: string;
}

export interface AirportPickup {
  code: string;
  name: string;
  address?: string;
  /** Verbatim crew pickup location from the guide. */
  pickupLocation: string;
  timeZone: "Eastern" | "Central" | "Mountain" | "Pacific";
  /**
   * Max wait after gate arrival, minutes. 40 for every market (customer
   * confirmed Nov 17: the standard 40 applies after GATE arrival across all
   * markets); DTW lists its own 45-minute exception.
   */
  maxWaitAfterGateArrivalMinutes?: number;
  waitExceptions?: WaitException[];
  staging?: StagingInfo;
  /** Call-ahead pickup model (DEN) — not a staging lot. */
  callAhead?: CallAheadInfo;
  /**
   * Long walking routes the agent gives one step at a time (MEM), in order.
   */
  walkingRoute?: string[];
  /** What to say when the crew is lost partway along a walking route. */
  walkingRouteRecoverySay?: string;
  airlineInstructions?: AirlinePickupInstruction[];
  /** Non-airline passenger-type variations (e.g. retail limo guests). */
  passengerTypeNotes?: PassengerTypeNote[];
  /** Any other guide notes, verbatim. */
  notes?: string[];
}

/** Airports the guide lists as no longer serviced. */
export interface DiscontinuedAirport {
  code: string;
  name: string;
  /** Last-known pickup from the guide, when it lists one. */
  lastKnownPickup?: string;
}

export const STANDARD_AIRPORT_WAIT_MINUTES = 40;
export const STANDARD_HOTEL_WAIT_MINUTES = 15;
export const DTW_AIRPORT_WAIT_MINUTES = 45;
export const ETIHAD_CLT_WAIT_MINUTES = 60;

/** Airports where UPS (5X) crews are picked up at a UPS facility, per guide §8. */
export const UPS_FACILITY_AIRPORTS = ["ABQ", "DEN", "JAN", "JAX", "PNS", "RIC"] as const;

/** Generic staging release line (guide §3), used when an airport gives no own line. */
export const GENERIC_STAGING_ARRIVAL_SAY =
  "Your driver is on the way and will be there in approximately 3 to 5 minutes.";

export const STAGING_PROCEDURE_STEPS = [
  "The driver waits in the designated staging area (typically 3 to 5 minutes from the pickup spot).",
  "The crew confirms with dispatch that they are physically at the pickup location.",
  "Only then does dispatch release the driver; the driver does not enter the pickup area before that confirmation.",
] as const;

/**
 * Script for airports the guide marks "Do not service" when NO trip is found.
 * If a trip IS found in the system, the crew is never turned away — the call
 * is handed to a live agent instead (guide, "Airports not serviced").
 */
export const NOT_SERVICED_SAY =
  "I'm not showing service with us at that airport. Please check with your crew scheduler for your transportation arrangements.";

/**
 * Whether the agent can actually trigger a curbside release (Step 5A).
 * Until the confirm_curbside tool and Make.com integration are implemented
 * and approved, this stays false: the per-airport staging release lines are
 * withheld from tool responses so the agent can never imply that dispatch
 * was notified or that a driver was released. Flipping this flag is part of
 * the Step 5A milestone, never before.
 */
export const CURBSIDE_RELEASE_LIVE = false;

/** Markets that exist but have no pickup instructions yet (guide §Market index). */
export const AIRPORTS_WITHOUT_INSTRUCTIONS: Array<{ code: string; name: string }> = [
  { code: "ATL", name: "Atlanta" },
  { code: "OKC", name: "Oklahoma City" },
  { code: "RAP", name: "Rapid City" },
];

export const DATA_SOURCE =
  "654 Global Airport Crew Pickup Guide v2 (Nov 13, 2026, Airline Dispatch Manual — Airport Pickup tab)";

export const ACTIVE_AIRPORTS: AirportPickup[] = [
  {
    code: "ABQ",
    name: "Albuquerque International Sunport",
    pickupLocation: "Your pickup is on the outer curb, outside doors 2 and 3.",
    timeZone: "Mountain",
    maxWaitAfterGateArrivalMinutes: 40,
    staging: {
      area: "Off-site (outside the airport)",
      note: "The driver stages outside the airport until dispatch confirms the crew is curbside.",
    },
    airlineInstructions: [
      {
        matchKeys: ["UPS"],
        label: "UPS crews",
        instruction: "The pickup is at the UPS Gateway, 3720 Spirit Dr SE, Albuquerque, NM 87106.",
      },
    ],
  },
  {
    code: "BDL",
    name: "Bradley International Airport",
    address: "Schoephoester Rd, Windsor Locks, CT 06096 (Hwy 91, Exit 40)",
    pickupLocation:
      "Go to Terminal A, Door 6. It's marked \"Flight Crew Pickup Only.\" Door 6 is marked on the curb on a steel post with a big Five (5) sign. The blue sign is to the left on the curbside of the doors. If you came out Door 5, look right — it will be the big Five (5) sign.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
    airlineInstructions: [
      {
        matchKeys: ["Delta", "American"],
        label: "Delta and American (same spot)",
        instruction:
          "Go to Terminal A, Door 6. It's marked \"Flight Crew Pickup Only.\" Door 6 is marked on the curb on a steel post with a big Five (5) sign. The blue sign is to the left on the curbside of the doors. If you came out Door 5, look right — it will be the big Five (5) sign.",
      },
    ],
    notes: [
      "Our vehicle may park at Door 6 for as long as needed.",
      "Customer-confirmed revision (Nov 17): the blue sign is to the left on the curbside of the doors, and crews coming out of Door 5 look right for the big Five (5) sign.",
    ],
  },
  {
    code: "CAE",
    name: "Columbia Metropolitan Airport",
    address: "3250 Airport Blvd, West Columbia, SC 29170",
    pickupLocation:
      "On the lower level, take the exit next to baggage claim into the prearranged parking lot. Wait by the bench and fountain, and your driver will meet you there.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
  },
  {
    code: "CHS",
    name: "Charleston International Airport",
    address: "5500 International Blvd, North Charleston, SC 29418",
    pickupLocation:
      "If you take the left exit, look to your right for our van. If you take the middle exit, look to your left.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
  },
  {
    code: "CLT",
    name: "Charlotte Douglas International Airport",
    address: "5501 Josh Birmingham Pkwy, Charlotte, NC 28208",
    pickupLocation:
      "Go downstairs to Arrivals and head outside baggage claim. After the first crosswalk, go right to Zone 1. That's the commercial lane on the first curb, closest to the building.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
    waitExceptions: [
      { matchKeys: ["Etihad"], appliesTo: "Etihad crews", minutes: ETIHAD_CLT_WAIT_MINUTES },
    ],
    staging: {
      area: "About 5 min from the terminal",
      note: "Don't release the driver until the crew is curbside (same rule as RDU).",
      arrivalSay:
        "Your driver is coming in from the staging area and should be there in about 3 to 5 minutes.",
    },
    airlineInstructions: [
      {
        matchKeys: ["American", "Etihad"],
        label: "American and Etihad (same spot)",
        instruction:
          "Go downstairs to Arrivals and head outside baggage claim. After the first crosswalk, go right to Zone 1. That's the commercial lane on the first curb, closest to the building.",
      },
    ],
  },
  {
    code: "CVG",
    name: "Cincinnati/Northern Kentucky International Airport",
    address: "3087 Terminal Dr, Hebron, KY 41048",
    pickupLocation: "Go to Zone 5. That's the area for shared-ride vans and limousines.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
  },
  {
    code: "DAB",
    name: "Daytona Beach International Airport",
    address: "700 Catalina Dr, Ste 300, Daytona Beach, FL 32114",
    pickupLocation:
      "Your pickup is on the east side of the airport at baggage claim 2. Follow the signs for Taxis and Limos.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
  },
  {
    code: "DEN",
    name: "Denver International Airport",
    address: "8500 Pena Blvd, Denver, CO 80249",
    pickupLocation:
      "Southwest or American: Door 417 on the east side of the terminal. Delta or United: Door 404 on the west side of the terminal. UPS crews: the front entrance of the UPS facility, 26400 East 75th Avenue.",
    timeZone: "Mountain",
    maxWaitAfterGateArrivalMinutes: 40,
    callAhead: {
      note: "When a crew calls for directions, alert the driver right away so they come in then rather than circling.",
    },
    airlineInstructions: [
      {
        matchKeys: ["Southwest", "American"],
        label: "Southwest or American",
        instruction: "Please go to Door 417 on the east side of the terminal.",
      },
      {
        matchKeys: ["Delta", "United"],
        label: "Delta or United",
        instruction: "Please go to Door 404 on the west side of the terminal.",
      },
      {
        matchKeys: ["UPS"],
        label: "UPS crews",
        instruction: "Your driver picks you up at the front entrance of the UPS facility, 26400 East 75th Avenue.",
      },
    ],
  },
  {
    code: "DTW",
    name: "Detroit Metropolitan Wayne County Airport",
    pickupLocation:
      "American and Delta use different terminals. American and Frontier: Evans Terminal commercial arrivals area, turn left and look for the Hotel Shuttle sign. Delta: Ground Transportation, in the Hotel Shuttle area of the McNamara Terminal, domestic arrivals.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: DTW_AIRPORT_WAIT_MINUTES,
    waitExceptions: [
      {
        matchKeys: ["all"],
        appliesTo: "all crews (airport-wide exception)",
        minutes: DTW_AIRPORT_WAIT_MINUTES,
      },
    ],
    airlineInstructions: [
      {
        matchKeys: ["American", "Frontier"],
        label: "American and Frontier",
        instruction: "Go to the Evans Terminal commercial arrivals area. Turn left and look for the Hotel Shuttle sign.",
      },
      {
        matchKeys: ["Delta"],
        label: "Delta",
        instruction:
          "Go to Ground Transportation, in the Hotel Shuttle area of the McNamara Terminal, domestic arrivals.",
      },
      {
        matchKeys: ["Delta international", "International Arrivals"],
        label: "Delta crew at International Arrivals",
        instruction:
          "The lower level in International Arrivals isn't the pickup spot. Please go to Ground Transportation in Domestic Arrivals, at the Hotel Shuttle area.",
      },
      {
        matchKeys: ["Signature", "FBO"],
        label: "Delta at the Signature South FBO",
        instruction: "The pickup is at 29900 N Line Rd, Gate 17A, Building 408.",
      },
    ],
    notes: [
      "American and Delta use different terminals — confirm the airline first.",
      "Internal (Signature South FBO): dispatch verifies the exact pickup or drop-off address with the FBO. Hand off to a live agent.",
      "Internal (rental vehicles): for Delta, the driver gets a temporary permit at the second white booth under the rideshare area, parks, then walks to the shuttle area to meet the crew. If a Delta crew asks, say: \"Your driver will walk over to meet you in the hotel shuttle area.\" For American, the driver gets a permit at the single white booth, then circles back to pick up at the curb.",
      "The manual lists DTW as a staging airport but gives no staging details (flagged — do not state a staging area to crews).",
    ],
  },
  {
    code: "ECP",
    name: "Northwest Florida Beaches International Airport",
    address: "6300 W Bay Pkwy, Panama City, FL 32409",
    pickupLocation: "Your pickup is at the second curb, at the front of the airport.",
    timeZone: "Central",
    maxWaitAfterGateArrivalMinutes: 40,
    passengerTypeNotes: [
      {
        for: "Retail limo guests",
        instruction: "Met inside baggage claim with a name sign. That process doesn't apply to airline crews.",
      },
    ],
  },
  {
    code: "FMN",
    name: "Four Corners Regional Airport",
    address: "1300 W Navajo St, Farmington, NM 87401",
    pickupLocation:
      "There's no designated pickup spot at Four Corners. Our driver pulls in at the terminal and waits for you.",
    timeZone: "Mountain",
    maxWaitAfterGateArrivalMinutes: 40,
  },
  {
    code: "FNT",
    name: "Bishop International Airport",
    address: "3425 Bristol Rd, Flint, MI 48507",
    pickupLocation: "Exit through the baggage claim area, and your driver will be right there.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
  },
  {
    code: "FWA",
    name: "Fort Wayne International Airport",
    address: "3801 W Ferguson Rd, Fort Wayne, IN 46809",
    pickupLocation: "Your pickup is between poles C and D.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
  },
  {
    code: "GEG",
    name: "Spokane International Airport",
    address: "9000 W Airport Dr, Spokane, WA 99224",
    pickupLocation:
      "Head to the far end of the airport, toward the airport exit. The pickup is under the Courtesy, Limo and Shuttle pickup zone, in the C Concourse baggage claim area.",
    timeZone: "Pacific", // per the guide's market index ("not stated in manual") — flagged
    maxWaitAfterGateArrivalMinutes: 40, // customer-confirmed Nov 17: standard 40 after gate arrival
    staging: {
      area: "Right outside the pickup area",
      note: "Staging: Yes, right outside the pickup area.",
    },
    notes: [
      "Customer-confirmed correction (Nov 17): the standard 40-minute wait after gate arrival applies to GEG. The manual still does not state GEG's time zone; 'Pacific' here comes from the guide's market index.",
    ],
  },
  {
    code: "GPT",
    name: "Gulfport-Biloxi International Airport",
    address: "14035 Airport Rd, Gulfport, MS 39503",
    pickupLocation: "Your pickup is at the second curb, in the limo and shuttle parking area.",
    timeZone: "Central",
    maxWaitAfterGateArrivalMinutes: 40,
  },
  {
    code: "HOU",
    name: "William P. Hobby Airport",
    pickupLocation:
      "Go outside baggage claim to the first curb of ground transportation, under the Hotel/Motel sign. It's the first door right outside arrivals.",
    timeZone: "Central",
    maxWaitAfterGateArrivalMinutes: 40,
  },
  {
    code: "HSV",
    name: "Huntsville International Airport",
    address: "1000 Glenn Hearn Blvd SW, Huntsville, AL 35824",
    pickupLocation: "Take the exit from baggage claim and head to the middle curb in the Courtesy Shuttle lane.",
    timeZone: "Central",
    maxWaitAfterGateArrivalMinutes: 40,
  },
  {
    code: "IAH",
    name: "George Bush Intercontinental Airport",
    pickupLocation:
      "In Terminal A arrivals, exit through door A114. Your driver is right in front, at the last curb in the parking lot where the limos are.",
    timeZone: "Central",
    maxWaitAfterGateArrivalMinutes: 40,
    airlineInstructions: [
      {
        matchKeys: ["Italian"],
        label: "Italian Air",
        instruction: "Go to Terminal D, Door 104.",
      },
    ],
    notes: ["All crews except Italian Air use Terminal A, Door A114."],
  },
  {
    code: "IND",
    name: "Indianapolis International Airport",
    address: "7800 Col. H. Weir Cook Memorial Dr, Indianapolis, IN 46241",
    pickupLocation:
      "Take the escalator down to Ground Transportation. Cross the walkway, and your pickup is between zones D and F.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
    staging: {
      area: "About 5 min from the terminal",
      note: "Crews have struggled to find this spot (Nov 11 call transcripts). If a crew sees a van outside the D-to-F area, don't send them to it — hand off so dispatch can confirm the driver's position.",
      arrivalSay:
        "Your driver is on the way from the staging area and should be there in approximately 3 to 5 minutes.",
    },
  },
  {
    code: "JAN",
    name: "Jackson-Medgar Wiley Evers International Airport",
    address: "100 International Dr, Jackson, MS 39208",
    pickupLocation: "Your pickup is at baggage claim, at the second curb.",
    timeZone: "Central",
    maxWaitAfterGateArrivalMinutes: 40,
    airlineInstructions: [
      {
        matchKeys: ["UPS"],
        label: "UPS crews",
        instruction:
          "The pickup is in the UPS terminal area. The UPS Gateway is at 710 Airport Rd, Bay 11, Flowood, MS 39232.",
      },
    ],
  },
  {
    code: "JAX",
    name: "Jacksonville International Airport",
    address: "2400 Yankee Clipper Dr, Jacksonville, FL",
    pickupLocation: "Go to Level 2, Departures, Door 1. It's all the way on the left side.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
    airlineInstructions: [
      {
        matchKeys: ["UPS"],
        label: "UPS crews",
        instruction: "The pickup is at the UPS Cargo Facility, 13850 Thomas Imeson Ave, Jacksonville, FL 32229.",
      },
    ],
  },
  {
    code: "LAF",
    name: "Purdue University Airport",
    address: "1501 Aviation Dr, West Lafayette, IN 47907",
    pickupLocation: "Your pickup is at the first curb.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
  },
  {
    code: "LAX",
    name: "Los Angeles International Airport",
    pickupLocation: "Go to Terminal 7, at the first door in Departures.",
    timeZone: "Pacific",
    maxWaitAfterGateArrivalMinutes: 40,
  },
  {
    code: "LEX",
    name: "Blue Grass Airport",
    address: "4000 Terminal Dr, Lexington, KY 40510",
    pickupLocation: "Your pickup is in front of the valet parking area, where the taxis stage.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
    notes: [
      "Guide source-issue correction: the manual's wording 'directly being where the taxis stage' should read 'behind' — the pickup is behind where the taxis stage.",
    ],
  },
  {
    code: "LGB",
    name: "Long Beach Airport",
    address: "4100 E Donald Douglas Dr, Long Beach, CA",
    pickupLocation: "Your pickup is at the second curb, by pole 8.",
    timeZone: "Pacific",
    maxWaitAfterGateArrivalMinutes: 40,
    notes: ["Driver parking is at 2640 N Lakewood Blvd, Long Beach, CA 90815."],
  },
  {
    code: "MDW",
    name: "Chicago Midway International Airport",
    address: "5700 S Cicero Ave, Chicago, IL 60638",
    pickupLocation: "Go to Departures, all the way to the last section, and wait under the Southwest Airlines sign.",
    timeZone: "Central",
    maxWaitAfterGateArrivalMinutes: 40,
    staging: {
      area: "Cell phone lot",
      note: "The driver waits in the cell phone lot.",
    },
  },
  {
    code: "MEM",
    name: "Memphis International Airport",
    address: "2491 Winchester Rd, Memphis, TN 38116",
    pickupLocation: "Limo area only — the pickup is at the \"Limo\" sign past Terminal C Door 10 (see the walking route steps; never shorten it to \"near Door 10\").",
    walkingRoute: [
      "Start at Terminal B, door 7 or 8.",
      "Turn right and walk east toward Terminal C. Terminal C will be on your right-hand side.",
      "Keep walking until you reach door 10.",
      "Exit through door 10, and cross the street using the crosswalk.",
      "After crossing, keep walking straight in the same direction, toward the parking garage.",
      "Keep going until you see a light blue sign that says \"Limo, Taxi, and Ride App.\"",
      "At that rideshare sign, turn left.",
      "Keep walking straight until you see a sign that says \"Limo.\" That's your pickup.",
    ],
    walkingRouteRecoverySay:
      "You're close. The pickup isn't at door 10. It's across the street, past the light blue sign, at the \"Limo\" sign.",
    timeZone: "Central",
    maxWaitAfterGateArrivalMinutes: 40,
    staging: {
      area: "Holding area (the airport allows two limos at the curb at a time)",
      note: "The airport only allows two limos at the curb at a time, so the driver waits in a holding area until the crew confirms they are physically curbside and ready; dispatch immediately notifies the driver, who tells airport personnel so they can pull up to the curb.",
      arrivalSay:
        "Thank you. The airport only allows two limos at the curb at a time, so your driver waits in a holding area until you're ready. I'm letting them know now, and they'll be there in approximately 3 to 5 minutes.",
    },
    notes: [
      "Warning (say): \"Please don't go to the shuttle bus area. Our pickup is in the limo area only.\"",
      "The route is long and crews get it wrong: give one step at a time, wait for the crew to confirm each landmark, and never shorten it to \"near Door 10.\"",
    ],
  },
  {
    code: "MLB",
    name: "Melbourne Orlando International Airport",
    pickupLocation:
      "Your pickup is in the commercial lane directly across from the terminal, in bay 1, 2 or 3.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
  },
  {
    code: "MYR",
    name: "Myrtle Beach International Airport",
    address: "1100 Jetport Rd, Myrtle Beach, SC 29577",
    pickupLocation:
      "Take the escalator down to ground level. Turn right and follow the signs to Ground Transportation, then exit through door 6. Your driver parks in the short-term lot just across the street and will walk over to meet you at door 6.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
  },
  {
    code: "OAK",
    name: "Oakland International Airport",
    pickupLocation: "Your pickup is at the curb outside the Hawaiian Airlines door in Terminal 1.",
    timeZone: "Pacific",
    maxWaitAfterGateArrivalMinutes: 40,
  },
  {
    code: "ORF",
    name: "Norfolk International Airport",
    pickupLocation:
      "Your pickup is at ground level by Departures door B. Take the stairs down on the left side.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
  },
  {
    code: "PAH",
    name: "Barkley Regional Airport",
    address: "100 Terminal Dr, West Paducah, KY 42086",
    pickupLocation: "Your pickup is outside Arrivals.",
    timeZone: "Central",
    maxWaitAfterGateArrivalMinutes: 40,
  },
  {
    code: "PNS",
    name: "Pensacola International Airport",
    address: "2430 Airport Blvd, Pensacola, FL 32504",
    pickupLocation: "Your pickup is in the prearranged parking section at the second curb.",
    timeZone: "Central",
    maxWaitAfterGateArrivalMinutes: 40,
    airlineInstructions: [
      {
        matchKeys: ["UPS"],
        label: "UPS crews",
        instruction: "Your driver picks you up at Suite 300, where PSA Airlines is located.",
      },
    ],
    passengerTypeNotes: [
      {
        for: "Retail limo guests",
        instruction: "Met at the 'Limousine' prearranged area at the second curb. That process doesn't apply to airline crews.",
      },
    ],
    notes: [
      "Internal (UPS route): the driver passes the normal pickup spot and employee parking, then turns right onto Service Center Rd, immediately right onto Francis Taylor Blvd, and left into the parking lot. Other listed UPS sites are the UPS Cargo Facility (2450 Airport Blvd) and the UPS MX facility (1 Merlion Way).",
    ],
  },
  {
    code: "RDU",
    name: "Raleigh-Durham International Airport",
    address: "John Brantley Blvd, Morrisville, NC 27560",
    pickupLocation: "Go to Arrivals door 5. Your pickup is under the canopy on the right.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
    staging: {
      area: "Waiting area (the driver waits on the lower level)",
      note: "The driver waits on the lower level until the crew is curbside.",
      arrivalSay:
        "Your driver is pulling down from the waiting area and should be there in about 3 to 5 minutes.",
    },
  },
  {
    code: "RIC",
    name: "Richmond International Airport",
    address: "1 Richard E. Byrd Terminal Dr, Richmond, VA",
    pickupLocation:
      "Go down the stairs to Arrivals and turn left. Exit through door 4, and your pickup is across the second sidewalk.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
    airlineInstructions: [
      {
        matchKeys: ["UPS"],
        label: "UPS crews",
        instruction: "The pickup is at the UPS Gateway, 1400 Lisle Rd, Richmond, VA 23250.",
      },
    ],
  },
  {
    code: "SAV",
    name: "Savannah/Hilton Head International Airport",
    address: "400 Airways Ave, Savannah, GA 31408",
    pickupLocation:
      "Delta: walk out under the sign for the Hotel Shuttle area — our vehicle will be right there. Southwest: your pickup is to the right of the taxi booth.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
    airlineInstructions: [
      {
        matchKeys: ["Delta"],
        label: "Delta",
        instruction: "Walk out under the sign for the Hotel Shuttle area. Our vehicle will be right there.",
      },
      {
        matchKeys: ["Southwest"],
        label: "Southwest",
        instruction: "Your pickup is to the right of the taxi booth.",
      },
    ],
  },
  {
    code: "SDF",
    name: "Louisville Muhammad Ali International Airport",
    address: "600 Terminal Dr, Louisville, KY 40209",
    pickupLocation: "American arrivals: your pickup is in the middle of the rideshare lane.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
    airlineInstructions: [
      {
        matchKeys: ["American"],
        label: "American arrivals",
        instruction: "Your pickup is in the middle of the rideshare lane.",
      },
    ],
    notes: [
      "The exact stopping point can shift toward the left end of the lane with traffic. American departure drop-offs are made at the middle of the American terminal.",
    ],
  },
  {
    code: "SFO",
    name: "San Francisco International Airport",
    pickupLocation: "Go to Terminal 1. Your pickup is between doors 6 and 7.",
    timeZone: "Pacific",
    maxWaitAfterGateArrivalMinutes: 40,
    staging: {
      area: "The Courtyard",
      note: "The driver stages at the Courtyard.",
    },
  },
  {
    code: "SJC",
    name: "San José Mineta International Airport",
    pickupLocation: "Go to the Airline Crew Pickup Zone. That's Zone 13, at the end of Terminal B.",
    timeZone: "Pacific",
    maxWaitAfterGateArrivalMinutes: 40,
  },
  {
    code: "SNA",
    name: "John Wayne Airport",
    address: "18601 Airport Way, Santa Ana, CA 92707",
    pickupLocation:
      "Go to Ground Transportation on the lower level, Arrivals. Southwest: your pickup is between poles 11 and 13. Delta: your pickup is at poles 3 to 5, by gate B.",
    timeZone: "Pacific",
    maxWaitAfterGateArrivalMinutes: 40,
    airlineInstructions: [
      {
        matchKeys: ["Southwest"],
        label: "Southwest",
        instruction: "Go to Ground Transportation on the lower level, Arrivals. Your pickup is between poles 11 and 13.",
      },
      {
        matchKeys: ["Delta"],
        label: "Delta",
        instruction: "Go to Ground Transportation on the lower level, Arrivals. Your pickup is at poles 3 to 5, by gate B.",
      },
    ],
    staging: {
      area: "Cell phone lot (2 to 3 min away)",
      note: "Staging: Yes, cell phone lot, 2 to 3 min away.",
      arrivalSay:
        "Your driver is coming from nearby and should be there in about 2 to 5 minutes.",
    },
    notes: [
      "Internal: Southwest's poles 11–13 location is marked \"until further notice\" as of April 10 in the manual (source issue — flagged as outdated).",
    ],
  },
  {
    code: "STL",
    name: "St. Louis Lambert International Airport",
    address: "10701 Lambert International Blvd, St. Louis, MO 63145",
    pickupLocation:
      "In Terminal 1, on the same level as baggage claim, exit through door 14, 15 or 16 into the yellow level of the parking garage. Your pickup is next to the taxi kiosk.",
    timeZone: "Central",
    maxWaitAfterGateArrivalMinutes: 40,
    notes: [
      "If the crew is lost, say: \"Follow the signs for taxis, and come out door 14, 15 or 16 to the yellow level of the parking garage.\"",
      "Internal: the manual marks this spot as critical. Crews at the wrong spot here have caused late and missed pickups, so confirm the door number before ending the call.",
    ],
  },
  {
    code: "TPA",
    name: "Tampa International Airport",
    address: "4100 George J. Bean Pkwy, Tampa, FL 33607",
    pickupLocation:
      "Southwest (domestic): your pickup is at Airside C. International flights and AeroMexico: your pickup is at Airside F. Please don't take the tram to the red terminal — our driver can't pick up there.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
    airlineInstructions: [
      {
        matchKeys: ["Southwest"],
        label: "Southwest (domestic)",
        instruction: "Your pickup is at Airside C.",
      },
      {
        matchKeys: ["International", "AeroMexico"],
        label: "International flights and AeroMexico",
        instruction: "Your pickup is at Airside F.",
      },
    ],
    notes: [
      "All crews: \"Please don't take the tram to the red terminal. Our driver can't pick up there.\"",
      "Internal: the manual gives the Southwest spot an informal nickname that must never be used with crews.",
    ],
  },
  {
    code: "TYS",
    name: "McGhee Tyson Airport",
    address: "2055 Alcoa Hwy, Alcoa, TN 37701",
    pickupLocation: "Go out the doors and turn right.",
    timeZone: "Eastern",
    maxWaitAfterGateArrivalMinutes: 40,
    notes: [
      "After the directions, give the vehicle description from the trip record so the crew can spot the driver.",
    ],
  },
  {
    code: "VPS",
    name: "Destin-Fort Walton Beach Airport",
    address: "1701 FL-85, Eglin AFB, FL 32542",
    pickupLocation:
      "Exit through the door between the rental car counters and baggage claim. Your driver is parked in the prearranged parking lot.",
    timeZone: "Central",
    maxWaitAfterGateArrivalMinutes: 40,
    passengerTypeNotes: [
      {
        for: "Retail limo guests",
        instruction: "Met in baggage claim with a name sign. That process doesn't apply to airline crews.",
      },
    ],
  },
];

export const DISCONTINUED_AIRPORTS: DiscontinuedAirport[] = [
  { code: "LBF", name: "North Platte" },
  { code: "MGM", name: "Montgomery", lastKnownPickup: "curbside outside baggage claim" },
  { code: "MHK", name: "Manhattan, KS", lastKnownPickup: "2nd curb outside baggage claim" },
  { code: "PDX", name: "Portland", lastKnownPickup: "3rd and last curb, Island 3" },
  { code: "SMF", name: "Sacramento", lastKnownPickup: "Terminal B, prearranged shuttle area, 2nd bay" },
];

/**
 * Airline-code quirks from the guide: how a spoken airline code maps when a
 * Moovex lookup under the spoken code finds nothing.
 *  - Hawaiian (HA) flights track under AS.
 *  - TE can mean American (AA).
 *  - 9E can mean Delta (DL).
 */
export const AIRLINE_CODE_ALIASES: Record<string, string> = {
  HA: "AS",
  TE: "AA",
  "9E": "DL",
};
