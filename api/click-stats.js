// Read assessment CTA click totals. Protected by CLICK_STATS_SECRET.
// Does not accept the secret in the query string (avoids log leakage).

import { timingSafeEqual } from "crypto";
import {
  readClickStats,
  redisConfigured,
  sofiaDate,
  trailingSofiaDates,
  vercelEnv,
} from "../lib/click-store.js";

function providedSecret(req) {
  const auth = String(req.headers.authorization || "");
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return String(req.headers["x-click-stats-secret"] || "").trim();
}

function secretOk(req) {
  const expected = String(process.env.CLICK_STATS_SECRET || "");
  const got = providedSecret(req);
  if (!expected || !got) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(got);
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function parseEnv(raw, fallback) {
  const e = String(raw || "").trim();
  if (e === "production" || e === "preview" || e === "development") return e;
  return fallback;
}

function queryValue(req, name) {
  if (req.query && req.query[name] != null) {
    const v = req.query[name];
    return Array.isArray(v) ? v[0] : v;
  }
  try {
    const host = String(req.headers && req.headers.host ? req.headers.host : "localhost");
    const u = new URL(String(req.url || "/"), "http://" + host);
    return u.searchParams.get(name);
  } catch {
    return null;
  }
}

function parseDays(raw) {
  if (raw == null || String(raw).trim() === "") return 14;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 60) return 14;
  return n;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ ok: false });
  }
  if (!process.env.CLICK_STATS_SECRET) {
    return res.status(503).json({ ok: false, error: "unconfigured" });
  }
  if (!secretOk(req)) {
    return res.status(401).json({ ok: false });
  }

  const env = parseEnv(queryValue(req, "env"), vercelEnv());
  const dateQ = String(queryValue(req, "date") || "").trim();
  const today = sofiaDate();
  const dates = /^\d{4}-\d{2}-\d{2}$/.test(dateQ)
    ? [dateQ]
    : trailingSofiaDates(parseDays(queryValue(req, "days")), today);

  if (!redisConfigured()) {
    return res.status(503).json({ ok: false, error: "unconfigured" });
  }

  try {
    const result = await readClickStats(env, dates);
    if (!result.ok) {
      console.error("click_stats_error", result.reason, result.status || "");
      return res.status(502).json({ ok: false });
    }
    return res.status(200).json({
      ok: true,
      timezone: "Europe/Sofia",
      env,
      today,
      generatedAt: new Date().toISOString(),
      totals: result.totals,
      days: result.days,
    });
  } catch (err) {
    console.error("click_stats_error", err && err.message ? err.message : "read_failed");
    return res.status(502).json({ ok: false });
  }
}
