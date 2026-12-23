// Tracked 302 from email CTAs to the Bioniq Wellness Assessment.
// GET increments cookieless counters; HEAD and ?notrack=1 skip Redis.

import { incrAssessmentClick, sanitizeSrc } from "../lib/click-store.js";

const DESTINATION = "https://shopbioniq.com/en-GB/Dose-IQ-GB";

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

function shouldTrack(req) {
  if (String(req.method || "").toUpperCase() !== "GET") return false;
  const notrack = String(queryValue(req, "notrack") || "").trim();
  return notrack !== "1";
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  const method = String(req.method || "").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    return res.status(405).end();
  }

  const src = sanitizeSrc(queryValue(req, "src"));

  if (shouldTrack(req)) {
    console.log("assessment_click", JSON.stringify({ src, ts: new Date().toISOString() }));
    try {
      await incrAssessmentClick(src);
    } catch (err) {
      console.error(
        "assessment_click_counter_error",
        err && err.message ? err.message : "incr_failed"
      );
    }
  }

  res.statusCode = 302;
  res.setHeader("Location", DESTINATION);
  return res.end();
}
