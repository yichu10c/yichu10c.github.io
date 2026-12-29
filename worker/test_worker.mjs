/**
 * Local harness: runs the built worker.js in plain Node against the real MiniMax
 * key, so the exact file that ships is exercised before deploy.
 *
 * Usage: MINIMAX_API_KEY=... node test_worker.mjs [worker.js]
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const workerPath = resolve(process.argv[2] || "./worker.js");
const worker = (await import(pathToFileURL(workerPath).href)).default;

const ORIGIN = "https://yichu10c.github.io";
const env = { MINIMAX_API_KEY: process.env.MINIMAX_API_KEY || "" };

let pass = 0;
let fail = 0;

function check(name, ok, detail = "") {
  if (ok) {
    pass += 1;
    console.log(`  PASS  ${name}${detail ? " — " + detail : ""}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${name}${detail ? " — " + detail : ""}`);
  }
}

async function call(question, { ip = "10.0.0.1", method = "POST", path = "/api/chat" } = {}) {
  const init = {
    method,
    headers: { "Origin": ORIGIN, "CF-Connecting-IP": ip },
  };
  if (method === "POST") {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify({ question });
  }
  const req = new Request(`https://chat.example.com${path}`, init);
  const res = await worker.fetch(req, env);
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body, headers: res.headers };
}

console.log(`worker: ${workerPath}`);
console.log(`key configured: ${Boolean(env.MINIMAX_API_KEY)}`);
console.log("");

console.log("health");
{
  const r = await call(null, { method: "GET", path: "/api/health" });
  check("GET /api/health -> 200", r.status === 200, `status=${r.status}`);
  check("reports model MiniMax-M4", r.body?.model === "MiniMax-M4", `model=${r.body?.model}`);
  check("KB embedded", (r.body?.kb_chars || 0) > 10000, `kb_chars=${r.body?.kb_chars}`);
  check("CORS origin echoed", r.headers.get("Access-Control-Allow-Origin") === ORIGIN);
}

console.log("");
console.log("guards (no MiniMax call expected)");
{
  const r = await call("what is 2+2");
  check("off-topic declines", r.status === 200 && /Yihone/.test(r.body?.answer || ""), r.body?.answer);

  const e = await call("   ");
  check("empty -> 400", e.status === 400, `status=${e.status}`);

  const l = await call("x".repeat(1200));
  check("1200 chars -> 400", l.status === 400, `status=${l.status}`);

  const nf = await call("hi", { path: "/api/nope" });
  check("unknown path -> 404", nf.status === 404, `status=${nf.status}`);
}

console.log("");
console.log("live MiniMax calls");
{
  const r = await call("What does Yihone do at Nationwide?");
  const answer = r.body?.answer || "";
  check("real question -> 200", r.status === 200, `status=${r.status}`);
  check("answer mentions Nationwide", /Nationwide/i.test(answer));
  check("answer is prose, not a numbered list", !/^\s*1\./m.test(answer));
  console.log(`        answer[0:180]: ${answer.slice(0, 180).replace(/\n/g, " ")}…`);

  const w = await call("Who is Yihone?");
  check('"Who is Yihone?" answered (not blocked)', w.status === 200 && (w.body?.answer || "").length > 80,
        `status=${w.status}, len=${(w.body?.answer || "").length}`);
}

console.log("");
console.log("live GitHub stats");
{
  const r = await call(null, { method: "GET", path: "/api/stats" });
  const b = r.body || {};
  check("GET /api/stats -> 200", r.status === 200, `status=${r.status}`);
  check("has user counts", typeof b.user?.public_repos === "number", `repos=${b.user?.public_repos} followers=${b.user?.followers}`);
  check("has real star total", typeof b.stars === "number", `stars=${b.stars}`);
  check("contribution days parsed", (b.contributions?.days?.length || 0) > 300, `days=${b.contributions?.days?.length}`);
  check("contribution total parsed", typeof b.contributions?.total === "number", `total=${b.contributions?.total}`);
  const first = b.contributions?.days?.[0];
  check("day shape is {date, level}", first && /^\d{4}-\d{2}-\d{2}$/.test(first.date) && first.level >= 0 && first.level <= 4,
        JSON.stringify(first));
  check("browser cache capped at a minute", /max-age=60/.test(r.headers.get("Cache-Control") || ""), r.headers.get("Cache-Control"));
  const r2 = await call(null, { method: "GET", path: "/api/stats" });
  check("second call served from Worker cache", r2.body?.fetched_at === b.fetched_at, `fetched_at=${r2.body?.fetched_at}`);
}

console.log("");
console.log("rate limit");
{
  const codes = [];
  for (let i = 0; i < 23; i += 1) {
    const r = await call("weather", { ip: "10.9.9.9" });
    codes.push(r.status);
  }
  const ok = codes.filter((c) => c === 200).length;
  const limited = codes.filter((c) => c === 429).length;
  check("throttles after 20/min", limited > 0 && ok <= 20, `200s=${ok}, 429s=${limited}`);
}

console.log("");
console.log(`RESULT: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
