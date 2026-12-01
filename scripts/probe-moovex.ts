// One-time sanitized probe of the live Moovex API (read-only).
// Prints key/type trees only — never credential or personal values.
// Run: node --env-file=.env scripts/probe-moovex.ts
const BASE_URL = process.env.MOOVEX_BASE_URL ?? "https://api.moovex.ai";
const CLIENT_ID = process.env.MOOVEX_CLIENT_ID ?? "";
const CLIENT_SECRET = process.env.MOOVEX_CLIENT_SECRET ?? "";
if (!CLIENT_ID || !CLIENT_SECRET) { console.error("missing MOOVEX_CLIENT_ID / MOOVEX_CLIENT_SECRET in .env"); process.exit(1); }

// personal/sensitive field names whose values must never be printed
const SENSITIVE = /phone|name|email|address|token|secret|password|passenger|first|last|notes|comment|street|zip|city|id\b/i;
const SAFE_PRINT = /^(?:status|type|kind|state|timezone|flightNumber|flight|airline|airportCode|code|recurring|count|total|limit|page|success|ok|verified)$/i;

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

function printTree(prefix: string, v: Json, depth = 0): void {
  const pad = "  ".repeat(depth);
  if (Array.isArray(v)) {
    console.log(`${pad}${prefix}: array(${v.length})`);
    if (v.length > 0) printTree(`${prefix}[0]`, v[0], depth);
    return;
  }
  if (v !== null && typeof v === "object") {
    console.log(`${pad}${prefix}: object{${Object.keys(v).length}}`);
    for (const [k, val] of Object.entries(v)) printTree(k, val as Json, depth + 1);
    return;
  }
  const label = prefix.split(".").pop() ?? prefix;
  if (typeof v === "string") {
    const ok = SAFE_PRINT.test(label);
    console.log(`${pad}${prefix}: string(len=${v.length})${ok && v.length <= 24 ? ` = ${JSON.stringify(v)}` : ""}`);
  } else if (typeof v === "number") {
    const ok = SAFE_PRINT.test(label) || /Time|date|count|total|limit|page|capacity|seats/i.test(label) === true;
    const showDate = /Time|time|date|Date/i.test(label);
    let extra = "";
    if (ok && showDate && v > 1_000_000_000) {
      extra = ` (→ ${new Date(v * (v < 1e12 ? 1000 : 1)).toISOString()})`;
    }
    console.log(`${pad}${prefix}: number=${ok ? String(v) : "<hidden>"}${extra}`);
  } else {
    console.log(`${pad}${prefix}: ${typeof v}=${v === true || v === false || v === null ? String(v) : "<hidden>"}`);
  }
}

const jsonHeaders = { "Content-Type": "application/json", Accept: "application/json" };

// 1) auth
const authRes = await fetch(`${BASE_URL}/api/v1/auth/client`, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }),
});
console.log("== AUTH status:", authRes.status);
const authBody = (await authRes.json()) as Json;
printTree("authResponse", authBody);
// extract token without printing it
const token = extractToken(authBody);
console.log("token found:", token ? `yes (len=${token.token.length}, path=${token.path})` : "NO");
if (!token) process.exit(1);

const moovexHeaders = {
  Authorization: `Bearer ${token.token}`,
  "Authorization-Type": "client",
  Accept: "application/json",
};

async function get(path: string): Promise<unknown> {
  const res = await fetch(`${BASE_URL}${path}`, { headers: moovexHeaders });
  console.log(`== GET ${path} → ${res.status}`);
  const body = (await res.json()) as Json;
  printTree(path.replace(/[^a-z0-9]+/gi, "_"), body);
  return body;
}

// 2) find one trip id: try a small page of trips if supported, else error
const listRes = await fetch(`${BASE_URL}/api/v1/trips?limit=1&page=1`, { headers: moovexHeaders });
console.log("== GET /api/v1/trips?limit=1&page=1 →", listRes.status);
const listBody = (await listRes.json()) as Json;
printTree("tripsList", listBody);

function extractToken(v: Json, path = ""): { token: string; path: string } | null {
  if (typeof v === "string" && /token|jwt/i.test(path) && v.length > 8) return { token: v, path };
  if (Array.isArray(v)) return null;
  if (v !== null && typeof v === "object") {
    for (const [k, val] of Object.entries(v)) {
      const r = extractToken(val as Json, path ? `${path}.${k}` : k);
      if (r) return r;
    }
  }
  return null;
}
