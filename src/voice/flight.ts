// Flight-number and airline extraction from raw STT transcripts (Step 4B fix).
//
// Why this exists: the deployed agent repeatedly asked for the airline code
// after the caller said "AA2551", because the transcript sometimes renders
// the flight number without the airline prefix (e.g. "to 551.") and nothing
// in the turn pipeline extracted what WAS present. This module gives the
// turn engine deterministic, offline extraction so:
//   • "AA2551" / "AA 2551" / "A A two five five one" → { AA, 2551 }
//   • "American Airlines 2551" / "American 2551"     → { AA, 2551 }
//   • "flight 2551" / "551"                          → { -, 2551 }
//   • "American" (answering an airline question)     → { AA, - }
// so find_crew_trip can be called immediately with what the caller said,
// and clarification is requested at most once per missing field.

/** Known IATA airline codes we can recognize inline. */
const KNOWN_CODES = new Set([
  "aa", "dl", "ua", "wn", "nk", "f9", "b6", "as", "g4", "ha",
  "ac", "lh", "ba", "ek", "af", "kl", "qr", "tk", "ei", "ib",
  "lx", "os", "sk", "ay", "tp", "az", "lo", "ms", "et", "kq",
  "sa", "sv", "at", "ey", "qf", "vs", "nh", "jl", "cx", "sq",
  "ke", "oz", "ca", "cz", "mu", "hu", "br", "ts", "ws", "pd", "wg",
]);

/** Airline names (longest first) → IATA code. */
const AIRLINE_NAMES: Array<[string, string]> = [
  ["american airlines", "AA"],
  ["delta air lines", "DL"],
  ["united airlines", "UA"],
  ["southwest airlines", "WN"],
  ["virgin atlantic", "VS"],
  ["cathay pacific", "CX"],
  ["singapore airlines", "SQ"],
  ["turkish airlines", "TK"],
  ["qatar airways", "QR"],
  ["british airways", "BA"],
  ["qantas airways", "QF"],
  ["korean air", "KE"],
  ["air canada", "AC"],
  ["air france", "AF"],
  ["etihad airways", "EY"],
  ["american", "AA"],
  ["southwest", "WN"],
  ["jetblue", "B6"],
  ["allegiant", "G4"],
  ["hawaiian", "HA"],
  ["alaska", "AS"],
  ["frontier", "F9"],
  ["lufthansa", "LH"],
  ["emirates", "EK"],
  ["aer lingus", "EI"],
  ["united", "UA"],
  ["delta", "DL"],
  ["spirit", "NK"],
  ["saudia", "SV"],
  ["qantas", "QF"],
  ["klm", "KL"],
];

/** Spoken digit words → digit (only converted inside full spoken sequences). */
const DIGIT_WORDS: Record<string, string> = {
  zero: "0", oh: "0", o: "0", one: "1", won: "1", two: "2", to: "2", too: "2",
  three: "3", tree: "3", four: "4", for: "4", five: "5", six: "6", sicks: "6",
  seven: "7", eight: "8", ait: "8", nine: "9", niner: "9", ten: "10",
};

/** Normalize a transcript for matching: lowercase, single-spaced, punctuation-lite. */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Convert runs of >= 3 consecutive spoken digit tokens into digits,
 * e.g. "a a two five five one" → "a a 2551", "united 4 4 3" → "united 443".
 * Numeric tokens already count toward a run, so "to 551" (2 tokens) is left
 * alone — normal sentences with "for"/"to" are not mangled.
 */
function spokenDigitsToNumeric(text: string): string {
  const isDigitToken = (w: string) =>
    /^\d+$/.test(w) || Object.prototype.hasOwnProperty.call(DIGIT_WORDS, w);
  const words = text.split(" ");
  const out: string[] = [];
  let run: string[] = [];
  const flush = () => {
    // A run converts when it is 3+ digit tokens, or when a pure number is
    // directly followed by exactly one more digit token: Deepgram sometimes
    // splits one utterance ("...88255" + "One. Where's my pickup?") and the
    // trailing word is the final digit of the flight number.
    const hasNumeric = run.some((w) => /^\d{3,}$/.test(w));
    if (run.length >= 3 || (run.length === 2 && hasNumeric)) {
      out.push(run.map((w) => (DIGIT_WORDS[w] ?? w)).join(""));
    } else {
      out.push(...run);
    }
    run = [];
  };
  for (const w of words) {
    if (isDigitToken(w)) run.push(w);
    else {
      flush();
      out.push(w);
    }
  }
  flush();
  return out.join(" ");
}

/**
 * Collapse runs of >= 2 single spoken letters into one token, so the spoken
 * airline code "a a 2551" becomes "aa 2551". Only runs that form a known
 * airline code are ever used (see KNOWN_CODES), so stray articles are safe.
 */
function spokenLettersToCode(text: string): string {
  const words = text.split(" ");
  const out: string[] = [];
  let run: string[] = [];
  const flush = () => {
    if (run.length >= 2) out.push(run.join(""));
    else out.push(...run);
    run = [];
  };
  for (const w of words) {
    if (/^[a-z]$/.test(w)) run.push(w);
    else {
      flush();
      out.push(w);
    }
  }
  flush();
  return out.join(" ");
}

/** True when the text just before `index` ends with a negation word ("not AA2515"). */
function isNegated(s: string, index: number): boolean {
  const before = s.slice(Math.max(0, index - 8), index).trim();
  return /\b(?:not|no|rather)\b$/i.test(before);
}

/** Find the airline code for a spoken/typed airline name, if any. */
export function airlineCodeFromText(text: string): string | undefined {
  const s = normalize(text);
  for (const [name, code] of AIRLINE_NAMES) {
    if (new RegExp(`\\b${name}\\b`).test(s)) return code;
  }
  return undefined;
}

/** Find a two-letter IATA code token in the text, if it is a known code. */
function knownCodeFromText(s: string): string | undefined {
  const m = /\b([a-z]{2})\b/.exec(s);
  if (m && KNOWN_CODES.has(m[1])) return m[1].toUpperCase();
  return undefined;
}

export interface FlightRef {
  /** IATA airline code, e.g. "AA". */
  airlineCode?: string;
  /** Flight number digits only, e.g. "2551". */
  flightNumber?: string;
}

/** Detect whether the caller is talking about the airport leg or the hotel run. */
export function extractPickupType(raw: string): "airport" | "hotel" | null {
  const s = normalize(raw);
  if (/\bairport\b|\bterminal\b|\bcurbside\b|\barrivals?\b|\baggage claim\b/.test(s)) return "airport";
  if (/\bhotel\b|\bmotel\b|\blodge\b/.test(s)) return "hotel";
  return null;
}

/** Compose the flightNumber argument for find_crew_trip ("AA" + "2551" → "AA2551"). */
export function composeFlightNumber(ref: FlightRef): string | undefined {
  if (ref.airlineCode && ref.flightNumber) return `${ref.airlineCode}${ref.flightNumber}`;
  if (ref.flightNumber) return ref.flightNumber;
  if (ref.airlineCode) return ref.airlineCode;
  return undefined;
}

/**
 * Extract a flight reference from a raw transcript. Never throws; returns
 * null when nothing flight-like is present.
 */
export function extractFlightRef(raw: string): FlightRef | null {
  const s = spokenLettersToCode(spokenDigitsToNumeric(normalize(raw)));
  const hasDigits = /\d/.test(s);
  const codeInText = airlineCodeFromText(s) ?? knownCodeFromText(s);
  if (!hasDigits && !codeInText) return null;

  // Airline name followed by digits: "American Airlines 2551",
  // "delta flight 2341", "united 4 4 3". Negated mentions ("not United 443,
  // American 2551") are skipped so the corrected airline wins.
  for (const [name, code] of AIRLINE_NAMES) {
    const pattern = new RegExp(
      `\\b${name}\\b(?:\\s*(?:air(?:lines)?|airways)?\\s*(?:flight)?\\s*(\\d{1,4})\\b)`,
      "gi",
    );
    for (const withNumber of s.matchAll(pattern)) {
      if (isNegated(s, withNumber.index ?? 0)) continue;
      return {
        airlineCode: code,
        ...(withNumber[1] ? { flightNumber: withNumber[1] } : {}),
      };
    }
  }

  // Known code + digits, glued or spaced: "AA2551", "AA 2551", "aa-2551".
  // Corrections ("it's AA2551, not AA2515") are resolved to the LAST match
  // that isn't negated — the corrected number always wins.
  const codedMatches = [...s.matchAll(/\b([a-z]{2})\s*(\d{1,4})\b/g)].filter((m) =>
    KNOWN_CODES.has(m[1]),
  );
  if (codedMatches.length > 0) {
    const good = codedMatches.filter((m) => !isNegated(s, m.index ?? 0));
    const chosen = (good.length > 0 ? good : codedMatches)[
      (good.length > 0 ? good : codedMatches).length - 1
    ];
    return { airlineCode: chosen[1].toUpperCase(), flightNumber: chosen[2] };
  }

  // "flight 2551" / "flight to 551" / "flight aa 2551" — accept any short
  // prefix token only when the caller explicitly said "flight".
  const flightWord = /\bflight\b\s*(?:to|on|for|the)?\s*([a-z]{0,2})?\s*(\d{1,4})\b/.exec(s);
  if (flightWord) {
    const prefix = flightWord[1];
    const airlineCode = prefix && KNOWN_CODES.has(prefix) ? prefix.toUpperCase() : undefined;
    return {
      ...(airlineCode ? { airlineCode } : {}),
      flightNumber: flightWord[2],
    };
  }

  // Spoken letters surface as confusable digits: "AA" is heard as "88"
  // ("A" ≈ "eight"). A digit run of 5-6 that starts with 88 is almost always
  // the airline code plus flight number ("88255" → AA 255), so recover both.
  const confusable = [...s.matchAll(/\b(88\d{3,4})\b/g)].filter(
    (m) => m[1].length >= 5 && !isNegated(s, m.index ?? 0),
  );
  if (confusable.length > 0) {
    const chosen = confusable[confusable.length - 1];
    return { airlineCode: "AA", flightNumber: chosen[1].slice(2) };
  }

  // Bare digits anywhere (e.g. STT dropped the airline prefix entirely).
  // The last non-negated number wins so corrections resolve correctly.
  const bareMatches = [...s.matchAll(/\b(\d{3,4})\b/g)];
  if (bareMatches.length > 0) {
    const good = bareMatches.filter((m) => !isNegated(s, m.index ?? 0));
    const chosen = (good.length > 0 ? good : bareMatches)[(good.length > 0 ? good : bareMatches).length - 1];
    return { flightNumber: chosen[1] };
  }

  // Airline mentioned with no number (e.g. answering "which airline?").
  if (codeInText) return { airlineCode: codeInText };
  return null;
}

/**
 * Deepgram sometimes splits one utterance into two final transcripts:
 * "I'm on flight AA2551" → "I'm on-site 88255." + "One. Where's my pickup?"
 * The trailing digit lands at the start of the next final. When the previous
 * final (within 8s) yielded a short bare flight number and the new final
 * opens with a digit word, prepend the previous text so the combined
 * extraction sees the full flight reference.
 */
export function mergeSplitFlight(
  prevText: string | undefined,
  prevAtMs: number | undefined,
  text: string,
  nowMs: number,
): string {
  if (!prevText || prevAtMs === undefined || nowMs - prevAtMs > 8000) return text;
  const prevRef = extractFlightRef(prevText);
  if (!prevRef?.flightNumber || prevRef.flightNumber.length > 3) return text;
  const firstWord = normalize(text).split(" ").filter(Boolean)[0] ?? "";
  const digit = DIGIT_WORDS[firstWord];
  if (!digit || digit.length !== 1) return text;
  if (prevRef.flightNumber.length + digit.length > 4) return text;
  return `${prevText} ${text}`;
}
