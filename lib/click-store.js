// Cookieless assessment CTA click counters.
// Storage: Upstash Redis REST (KV_REST_API_URL / KV_REST_API_TOKEN).
// Keys are prefixed by VERCEL_ENV so preview data cannot land in production counts.
// Dates are calendar days in Europe/Sofia. No IP, cookies, or identifiers are stored.

const KEY_VERSION = "click:v1";
const LINK_ID = "assessment";
const REDIS_TIMEOUT_MS = 1500;
const SRC_MAX = 40;
const DEFAULT_SRC = "direct";

export function sofiaDate(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Sofia",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

export function vercelEnv() {
  const e = String(process.env.VERCEL_ENV || "development");
  if (e === "production" || e === "preview" || e === "development") return e;
  return "development";
}

export function sanitizeSrc(raw) {
  const cleaned = String(raw == null ? "" : raw)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, SRC_MAX);
  return cleaned || DEFAULT_SRC;
}

export function keyPrefix(env) {
  return `${KEY_VERSION}:${env}:${LINK_ID}:`;
}

export function totalKey(env) {
  return `${keyPrefix(env)}total`;
}

export function bySrcKey(env) {
  return `${keyPrefix(env)}by_src`;
}

export function dayTotalKey(env, date) {
  return `${keyPrefix(env)}day:${date}:total`;
}

export function dayBySrcKey(env, date) {
  return `${keyPrefix(env)}day:${date}:by_src`;
}

export function trailingSofiaDates(days, today = sofiaDate()) {
  const n = Math.max(1, Math.min(60, Number(days) || 14));
  const out = [];
  const [y, m, d] = today.split("-").map(Number);
  for (let i = n - 1; i >= 0; i--) {
    const dt = new Date(Date.UTC(y, m - 1, d - i));
    const yyyy = String(dt.getUTCFullYear());
    const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(dt.getUTCDate()).padStart(2, "0");
    out.push(`${yyyy}-${mm}-${dd}`);
  }
  return out;
}

function redisCreds() {
  const url = process.env.KV_REST_API_URL || "";
  const token = process.env.KV_REST_API_TOKEN || "";
  return { url: url.replace(/\/$/, ""), token };
}

export function redisConfigured() {
  const { url, token } = redisCreds();
  return Boolean(url && token);
}

async function redisPipeline(commands, timeoutMs = REDIS_TIMEOUT_MS) {
  const { url, token } = redisCreds();
  if (!url || !token) return { ok: false, reason: "unconfigured" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${url}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(commands),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { ok: false, reason: "http", status: res.status, text: String(text).slice(0, 200) };
    }
    const data = await res.json();
    return { ok: true, data };
  } catch (err) {
    const aborted = err && (err.name === "AbortError" || err.code === "ABORT_ERR");
    return { ok: false, reason: aborted ? "timeout" : "fetch_failed" };
  } finally {
    clearTimeout(timer);
  }
}

function unwrap(result) {
  if (result && typeof result === "object" && "result" in result) return result.result;
  return result;
}

function toCount(raw) {
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

function hashToCounts(hash) {
  const out = {};
  if (!hash) return out;
  const entries = Array.isArray(hash)
    ? (function pairs(arr) {
        const o = {};
        for (let i = 0; i + 1 < arr.length; i += 2) o[String(arr[i])] = arr[i + 1];
        return o;
      })(hash)
    : hash;
  if (!entries || typeof entries !== "object") return out;
  for (const [field, raw] of Object.entries(entries)) {
    out[String(field)] = toCount(raw);
  }
  return out;
}

export async function incrAssessmentClick(src) {
  const env = vercelEnv();
  const date = sofiaDate();
  const safeSrc = sanitizeSrc(src);
  const commands = [
    ["INCR", totalKey(env)],
    ["HINCRBY", bySrcKey(env), safeSrc, "1"],
    ["INCR", dayTotalKey(env, date)],
    ["HINCRBY", dayBySrcKey(env, date), safeSrc, "1"],
  ];
  const result = await redisPipeline(commands);
  if (!result.ok) {
    console.error("assessment_click_counter_error", result.reason, result.status || "");
  }
  return result.ok;
}

export async function readClickStats(env, dates) {
  const list = (Array.isArray(dates) ? dates : [])
    .map(String)
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));

  const commands = [
    ["GET", totalKey(env)],
    ["HGETALL", bySrcKey(env)],
  ];
  for (const date of list) {
    commands.push(["GET", dayTotalKey(env, date)]);
    commands.push(["HGETALL", dayBySrcKey(env, date)]);
  }

  const got = await redisPipeline(commands, 4000);
  if (!got.ok) return { ok: false, reason: got.reason, status: got.status };

  const rows = Array.isArray(got.data) ? got.data : [];
  const totals = {
    all: toCount(unwrap(rows[0])),
    bySrc: hashToCounts(unwrap(rows[1])),
  };
  const days = {};
  for (let i = 0; i < list.length; i++) {
    const total = toCount(unwrap(rows[2 + i * 2]));
    const bySrc = hashToCounts(unwrap(rows[3 + i * 2]));
    days[list[i]] = { total, bySrc };
  }
  return { ok: true, totals, days };
}
