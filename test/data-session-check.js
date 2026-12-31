"use strict";

// data.js 假请求测试：最长会话分段、每日统计。
// 运行：node test/data-session-check.js
const assert = require("assert");
const path = require("path");
const data = require(path.join(path.resolve(__dirname, ".."), "data.js"));

const now = Date.UTC(2026, 11, 30, 12, 0, 0);
const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const sessions = [
  { id: "s1", time: { created: now - 3 * HOUR, updated: now - 40 * MIN } },
  { id: "s2", time: { created: now - 5 * HOUR, updated: now - 30 * MIN } },
  { id: "s3", time: { created: now - 10 * DAY, updated: now - 5 * MIN } },
];

function msg(created, withTokens) {
  const m = { time: { created } };
  if (withTokens) {
    m.tokens = { input: 10, output: 5, reasoning: 0, cache: { read: 100, write: 0 } };
    m.model = { providerID: "p", id: "m" };
  }
  return m;
}

// s1: 3 assistant messages, 10 min apart => one 20-minute session
const s1Assistant = [msg(now - 70 * MIN, true), msg(now - 60 * MIN, true), msg(now - 50 * MIN, true)];
// s2: assistant at -3h and -1h (2h gap => split), then -50min; compaction at -45min extends second segment to 15 min
const s2Assistant = [msg(now - 3 * HOUR, true), msg(now - 1 * HOUR, true), msg(now - 50 * MIN, true)];
const s2Compaction = [msg(now - 45 * MIN, false)];
// s3: two runs 10 days apart: 30 minutes long (old) and 5 minutes long (today)
const s3Assistant = [
  msg(now - 10 * DAY, true),
  msg(now - 10 * DAY + 30 * MIN, true),
  msg(now - 15 * MIN, true),
  msg(now - 10 * MIN, true),
];

const messagesBySession = {
  s1: { assistant: s1Assistant, compaction: [] },
  s2: { assistant: s2Assistant, compaction: s2Compaction },
  s3: { assistant: s3Assistant, compaction: [] },
};

const request = async function (method, p) {
  if (p.startsWith("/api/session?")) return { ok: true, json: { data: sessions, cursor: null } };
  const m = p.match(/^\/api\/session\/([^/]+)\/message\?type=([a-z]+)/);
  if (!m) return { ok: false, status: 404, error: "no route" };
  const type = m[2];
  const all = (messagesBySession[m[1]] && messagesBySession[m[1]][type]) || [];
  const sorted = all.slice().sort(function (a, b) { return b.time.created - a.time.created; });
  if (/cursor=/.test(p)) return { ok: true, json: { data: [], cursor: null } };
  return { ok: true, json: { data: sorted, cursor: null } };
};

(async function () {
  // today stats path starts at local midnight (UTC here: no offset provider injected)
  assert.strictEqual(
    data.buildStatsPath("today", now),
    "/api/experimental/session/stats?tools=none&from=" + Date.UTC(2026, 11, 30),
    "today stats query uses local midnight"
  );
  const heat = await data.loadHeatmap(request, { now: now });
  assert.strictEqual(heat.sessions, 3, "active sessions");
  assert.strictEqual(heat.scanned, 3, "scanned sessions");
  assert.strictEqual(heat.failed, 0, "failed sessions");
  // 30 minutes from s3's first run; NOT 10 days (updated - created) and NOT s2's 2h gap
  assert.strictEqual(heat.longestSessionMs, 30 * MIN, "longest continuous run = 30 min, got " + heat.longestSessionMs / MIN + " min");
  // s2's second run: -1h to -45min (compaction counts as activity) = 15 min
  // day tokens still sum assistant messages with tokens only (s2 compaction has no tokens)
  const keys = Object.keys(heat.days);
  assert.ok(keys.length >= 2, "day buckets: " + keys.join(","));
  assert.strictEqual(heat.hours.length, 24, "24 hourly buckets");
  const hourSum = heat.hours.reduce(function (s, h) { return s + h.tokens; }, 0);
  assert.strictEqual(hourSum, heat.days["2026-12-30"].tokens, "hour buckets sum to today's day total");
  assert.ok(heat.hours[11].tokens > 0, "messages at 11:xx land in hour 11");
  assert.ok(heat.hours[10].tokens > 0, "messages at 10:50 land in hour 10");

  // incremental scan: only the changed session is fetched, no double counting, same result as full scan
  const now2 = now + 2 * HOUR;
  sessions[0].time.updated = now2 - 30 * MIN;
  messagesBySession.s1.assistant.unshift(msg(now2 - 40 * MIN, true));
  const requested = [];
  const request2 = async function (method, p) {
    requested.push(p);
    return request(method, p);
  };
  const second = await data.loadHeatmap(request2, { now: now2, cache: heat });
  assert.strictEqual(second.scanned, 1, "only the changed session is scanned");
  assert.strictEqual(second.sessions, 3, "active sessions still listed");
  assert.ok(!requested.some(function (p) { return p.indexOf("/s2/") >= 0 || p.indexOf("/s3/") >= 0; }), "unchanged sessions are not fetched");
  const incKey = "2026-12-30";
  assert.strictEqual(second.days[incKey].tokens, heat.days[incKey].tokens + 115, "incremental adds only the new message tokens");
  assert.strictEqual(second.hours[13].tokens, 115, "new message lands in hour 13");
  const full2 = await data.loadHeatmap(request, { now: now2, cache: null });
  assert.strictEqual(second.days[incKey].tokens, full2.days[incKey].tokens, "incremental day total matches full scan");
  assert.strictEqual(second.longestSessionMs, full2.longestSessionMs, "incremental longest session matches full scan");
  console.log("data.js session check OK: longestSessionMs =", heat.longestSessionMs / MIN, "min");
})().catch(function (e) {
  console.error(e);
  process.exit(1);
});
