import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

import goAssessment from "../api/go-assessment.js";
import clickStats from "../api/click-stats.js";
import { sofiaDate, trailingSofiaDates } from "../lib/click-store.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DESTINATION = "https://shopbioniq.com/en-GB/Dose-IQ-GB";
const SECRET = "test-click-stats-secret";

function loadVercelConfig() {
  const raw = readFileSync(join(ROOT, "vercel.json"), "utf8");
  return JSON.parse(raw);
}

function mockRes() {
  const headers = {};
  return {
    statusCode: 200,
    headers,
    body: "",
    setHeader(key, value) {
      headers[String(key).toLowerCase()] = value;
    },
    getHeader(key) {
      return headers[String(key).toLowerCase()];
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = JSON.stringify(payload);
      this.setHeader("content-type", "application/json");
      return this;
    },
    end(chunk) {
      if (chunk) this.body += String(chunk);
      this.ended = true;
      return this;
    },
  };
}

function parseQuery(url) {
  const u = new URL(url, "http://localhost");
  const query = {};
  for (const [k, v] of u.searchParams.entries()) query[k] = v;
  return { pathname: u.pathname, query };
}

async function invoke(handler, { method = "GET", url = "/", headers = {} } = {}) {
  const { query } = parseQuery(url);
  const req = {
    method,
    url,
    query,
    headers: { host: "localhost", ...headers },
  };
  const res = mockRes();
  await handler(req, res);
  return res;
}

function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v == null) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(prev)) {
        if (v == null) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

function installFetchMock(impl) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (!href.includes("/pipeline")) {
      return original(url, init);
    }
    calls.push({ url: href, init });
    if (impl) return impl(url, init, calls);
    return {
      ok: true,
      status: 200,
      json: async () => [{ result: 1 }, { result: 1 }, { result: 1 }, { result: 1 }],
      text: async () => "",
    };
  };
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

async function withLocalServer(fn) {
  const vercel = loadVercelConfig();
  const rewrite = (vercel.rewrites || []).find((r) => r.source === "/go/assessment");
  const server = createServer(async (req, res) => {
    const { pathname } = parseQuery(req.url || "/");
    try {
      if (pathname === "/go/assessment" && rewrite) {
        req.query = parseQuery(req.url || "/").query;
        await goAssessment(req, res);
        return;
      }
      if (pathname === "/api/click-stats") {
        req.query = parseQuery(req.url || "/").query;
        await clickStats(req, res);
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err && err.message ? err.message : err));
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

test("vercel.json stays valid JSON and keeps language rewrites", () => {
  const vercel = loadVercelConfig();
  assert.equal(Array.isArray(vercel.rewrites), true);
  const sources = vercel.rewrites.map((r) => r.source);
  assert.equal(sources.includes("/go/assessment"), true);
  assert.equal(
    vercel.rewrites.find((r) => r.source === "/go/assessment").destination,
    "/api/go-assessment"
  );
  for (const source of [
    "/:lang(en|de|fr|it|es|pt|nl|pl|cs)/contact",
    "/:lang(en|de|fr|it|es|pt|nl|pl|cs)/contact.html",
    "/:lang(en|de|fr|it|es|pt|nl|pl|cs)",
    "/:lang(en|de|fr|it|es|pt|nl|pl|cs)/",
  ]) {
    assert.equal(sources.includes(source), true, `missing rewrite ${source}`);
  }
});

test("GET /go/assessment and ?src=score-only 302 to the shop with no-store", async () => {
  await withEnv(
    {
      KV_REST_API_URL: "https://example.upstash.io",
      KV_REST_API_TOKEN: "token",
      VERCEL_ENV: "production",
    },
    async () => {
      const fetchMock = installFetchMock();
      try {
        await withLocalServer(async (base) => {
          for (const path of ["/go/assessment", "/go/assessment?src=score-only"]) {
            const res = await fetch(base + path, { redirect: "manual" });
            assert.equal(res.status, 302, path);
            assert.equal(res.headers.get("location"), DESTINATION, path);
            assert.equal(res.headers.get("cache-control"), "no-store", path);
          }
        });
        assert.equal(fetchMock.calls.length, 2);
        const firstBody = JSON.parse(fetchMock.calls[0].init.body);
        const secondBody = JSON.parse(fetchMock.calls[1].init.body);
        assert.equal(firstBody[1][2], "direct");
        assert.equal(secondBody[1][2], "score-only");
        assert.match(String(fetchMock.calls[0].url), /\/pipeline$/);
      } finally {
        fetchMock.restore();
      }
    }
  );
});

test("HEAD and ?notrack=1 return 302 without calling Upstash", async () => {
  await withEnv(
    {
      KV_REST_API_URL: "https://example.upstash.io",
      KV_REST_API_TOKEN: "token",
      VERCEL_ENV: "preview",
    },
    async () => {
      const fetchMock = installFetchMock();
      try {
        const head = await invoke(goAssessment, { method: "HEAD", url: "/api/go-assessment" });
        assert.equal(head.statusCode, 302);
        assert.equal(head.getHeader("location"), DESTINATION);
        assert.equal(head.getHeader("cache-control"), "no-store");

        const skipped = await invoke(goAssessment, {
          method: "GET",
          url: "/api/go-assessment?src=morning&notrack=1",
        });
        assert.equal(skipped.statusCode, 302);
        assert.equal(skipped.getHeader("location"), DESTINATION);
        assert.equal(fetchMock.calls.length, 0);

        const post = await invoke(goAssessment, { method: "POST", url: "/api/go-assessment" });
        assert.equal(post.statusCode, 405);
      } finally {
        fetchMock.restore();
      }
    }
  );
});

test("GET click increments the expected Redis keys", async () => {
  await withEnv(
    {
      KV_REST_API_URL: "https://example.upstash.io/",
      KV_REST_API_TOKEN: "token",
      VERCEL_ENV: "production",
    },
    async () => {
      const fetchMock = installFetchMock();
      try {
        const res = await invoke(goAssessment, {
          method: "GET",
          url: "/api/go-assessment?src=Score-Only!!",
        });
        assert.equal(res.statusCode, 302);
        assert.equal(fetchMock.calls.length, 1);
        const commands = JSON.parse(fetchMock.calls[0].init.body);
        const today = sofiaDate();
        assert.deepEqual(commands, [
          ["INCR", "click:v1:production:assessment:total"],
          ["HINCRBY", "click:v1:production:assessment:by_src", "score-only", "1"],
          ["INCR", `click:v1:production:assessment:day:${today}:total`],
          ["HINCRBY", `click:v1:production:assessment:day:${today}:by_src`, "score-only", "1"],
        ]);
      } finally {
        fetchMock.restore();
      }
    }
  );
});

test("Redis failure still returns the 302", async () => {
  await withEnv(
    {
      KV_REST_API_URL: "https://example.upstash.io",
      KV_REST_API_TOKEN: "token",
      VERCEL_ENV: "development",
    },
    async () => {
      const fetchMock = installFetchMock(async () => {
        throw new Error("network down");
      });
      try {
        const res = await invoke(goAssessment, { method: "GET", url: "/api/go-assessment" });
        assert.equal(res.statusCode, 302);
        assert.equal(res.getHeader("location"), DESTINATION);
      } finally {
        fetchMock.restore();
      }
    }
  );
});

test("GET /api/click-stats rejects missing or bad secrets", async () => {
  await withEnv(
    {
      CLICK_STATS_SECRET: SECRET,
      KV_REST_API_URL: "https://example.upstash.io",
      KV_REST_API_TOKEN: "token",
      VERCEL_ENV: "production",
    },
    async () => {
      const missing = await invoke(clickStats, { url: "/api/click-stats" });
      assert.equal(missing.statusCode, 401);
      assert.equal(missing.getHeader("cache-control"), "no-store");

      const bad = await invoke(clickStats, {
        url: "/api/click-stats",
        headers: { authorization: "Bearer wrong-secret" },
      });
      assert.equal(bad.statusCode, 401);

      const querySecret = await invoke(clickStats, {
        url: `/api/click-stats?secret=${SECRET}`,
      });
      assert.equal(querySecret.statusCode, 401);
    }
  );
});

test("GET /api/click-stats returns structured counts with a valid secret", async () => {
  const today = sofiaDate();
  const dates = trailingSofiaDates(14, today);
  await withEnv(
    {
      CLICK_STATS_SECRET: SECRET,
      KV_REST_API_URL: "https://example.upstash.io",
      KV_REST_API_TOKEN: "token",
      VERCEL_ENV: "production",
    },
    async () => {
      const fetchMock = installFetchMock(async (_url, init) => {
        const commands = JSON.parse(init.body);
        const data = commands.map((cmd) => {
          if (cmd[0] === "GET" && String(cmd[1]).endsWith(":total") && !String(cmd[1]).includes(":day:")) {
            return { result: "7" };
          }
          if (cmd[0] === "HGETALL" && String(cmd[1]).endsWith(":by_src") && !String(cmd[1]).includes(":day:")) {
            return { result: { "score-only": "5", morning: "2" } };
          }
          if (cmd[0] === "GET") return { result: cmd[1].includes(today) ? "3" : "0" };
          if (cmd[0] === "HGETALL") {
            return { result: cmd[1].includes(today) ? { "score-only": "3" } : {} };
          }
          return { result: null };
        });
        return {
          ok: true,
          status: 200,
          json: async () => data,
          text: async () => "",
        };
      });
      try {
        const viaBearer = await invoke(clickStats, {
          url: "/api/click-stats?days=14",
          headers: { authorization: `Bearer ${SECRET}` },
        });
        assert.equal(viaBearer.statusCode, 200);
        const body = JSON.parse(viaBearer.body);
        assert.equal(body.ok, true);
        assert.equal(body.timezone, "Europe/Sofia");
        assert.equal(body.env, "production");
        assert.equal(body.today, today);
        assert.equal(typeof body.generatedAt, "string");
        assert.deepEqual(body.totals, { all: 7, bySrc: { "score-only": 5, morning: 2 } });
        assert.equal(Object.keys(body.days).length, 14);
        assert.deepEqual(body.days[today], { total: 3, bySrc: { "score-only": 3 } });
        assert.deepEqual(Object.keys(body.days), dates);

        const viaHeader = await invoke(clickStats, {
          url: `/api/click-stats?date=${today}&env=preview`,
          headers: { "x-click-stats-secret": SECRET },
        });
        assert.equal(viaHeader.statusCode, 200);
        const dayBody = JSON.parse(viaHeader.body);
        assert.equal(dayBody.env, "preview");
        assert.deepEqual(Object.keys(dayBody.days), [today]);
      } finally {
        fetchMock.restore();
      }
    }
  );
});

test("click-stats returns 503 when the secret is unconfigured", async () => {
  await withEnv({ CLICK_STATS_SECRET: null }, async () => {
    const res = await invoke(clickStats, {
      url: "/api/click-stats",
      headers: { authorization: "Bearer anything" },
    });
    assert.equal(res.statusCode, 503);
  });
});
