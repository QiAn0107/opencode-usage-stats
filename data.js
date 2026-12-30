"use strict";

// 通过注入的 request(method, path) 读取 OpenCode 本地服务：
//  - 汇总区间：GET /api/experimental/session/stats?tools=none[&from=...]
//  - 每日明细：GET /api/session 列表 → 逐会话 assistant/compaction 消息，按本地日累加
//    Token、assistant 轮数，以及按模型的 Token（同一次扫描，不额外发请求）。

const fmt = require("./format.js");

const DAY_MS = fmt.DAY_MS;
const HEATMAP_DAYS = fmt.HEATMAP_DAYS;
const MESSAGE_PAGE = 200; // 消息列表 limit 上限为 200
const SESSION_PAGE = 1000;
const MAX_SESSION_PAGES = 50;
const MAX_MESSAGE_PAGES = 100;
const CONCURRENCY = 6;
const SESSION_GAP_MS = 60 * 60 * 1000; // 超过 1 小时无消息视为新的一次会话，不把隔天续聊算成一次

function buildStatsPath(range, nowMs) {
  const params = ["tools=none"];
  const now = nowMs || Date.now();
  if (range === "today") {
    params.push("from=" + Math.floor(fmt.startOfDay(now)));
  } else if (range === "7d" || range === "30d") {
    const days = range === "7d" ? 7 : 30;
    params.push("from=" + Math.floor(now - days * DAY_MS));
  }
  return "/api/experimental/session/stats?" + params.join("&");
}

function httpError(res) {
  const status = res ? res.status : 0;
  const detail = res && res.error ? res.error : "HTTP " + status;
  const err = new Error(status === 0 ? "无法连接到 OpenCode 服务" : detail);
  err.status = status;
  return err;
}

async function fetchBody(request, path) {
  const res = await request("GET", path);
  if (!res || res.ok !== true) throw httpError(res);
  return res.json || {};
}

// 模型显示名不带思考等级后缀（variant），同一模型的不同等级合并统计。
function modelName(ref) {
  const m = ref || {};
  return (m.providerID ? m.providerID + "/" : "") + (m.id || "unknown");
}

async function loadStats(request, range, nowMs) {
  const body = await fetchBody(request, buildStatsPath(range, nowMs || Date.now()));
  const raw = body.data !== undefined ? body.data : body;
  if (!raw || !raw.tokens) throw new Error("统计接口返回格式异常");
  const models = Array.isArray(raw.models) ? raw.models.slice() : [];
  models.sort(function (a, b) {
    return fmt.totalTokens(b.tokens) - fmt.totalTokens(a.tokens);
  });
  return {
    range: raw.range || null,
    sessions: raw.sessions || 0,
    subagents: raw.subagents || 0,
    prompts: raw.prompts || 0,
    steps: raw.steps || 0,
    tokens: raw.tokens,
    cost: raw.cost || 0,
    activeDays: raw.activeDays || 0,
    streak: raw.streak || 0,
    models: models,
  };
}

async function listSessions(request) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < MAX_SESSION_PAGES; page++) {
    const path = cursor
      ? "/api/session?cursor=" + encodeURIComponent(cursor)
      : "/api/session?limit=" + SESSION_PAGE;
    const body = await fetchBody(request, path);
    const batch = Array.isArray(body.data) ? body.data : [];
    for (let i = 0; i < batch.length; i++) out.push(batch[i]);
    const next = body.cursor && body.cursor.next;
    if (!next || batch.length === 0) break;
    cursor = next;
  }
  return out;
}

// 倒序翻页直到早于 cutoff 的消息。后续页只带 type + cursor（带 order 会被服务端拒绝）。
async function collectSessionMessages(request, sessionId, type, cutoff, sink, onCreated) {
  const base = "/api/session/" + encodeURIComponent(sessionId) + "/message?type=" + type;
  let path = base + "&limit=" + MESSAGE_PAGE + "&order=desc";
  for (let page = 0; page < MAX_MESSAGE_PAGES; page++) {
    const body = await fetchBody(request, path);
    const batch = Array.isArray(body.data) ? body.data : [];
    let reachedOld = false;
    for (let i = 0; i < batch.length; i++) {
      const m = batch[i];
      const created = m && m.time && typeof m.time.created === "number" ? m.time.created : 0;
      if (created && created < cutoff) {
        reachedOld = true;
        continue;
      }
      if (created) {
        if (onCreated) onCreated(created);
        if (m.tokens) sink(m, created, type);
      }
    }
    const next = body.cursor && body.cursor.next;
    if (reachedOld || !next) break;
    path = base + "&cursor=" + encodeURIComponent(next);
  }
}

async function loadHeatmap(request, options) {
  const opts = options || {};
  const now = opts.now || Date.now();
  const cutoff = now - HEATMAP_DAYS * DAY_MS;
  const sessions = await listSessions(request);

  // 最长会话：近一年扫描到的消息里，相邻消息间隔不超过 1 小时的最长连续时段
  // （同一会话隔天续聊、或会话对象从创建到最终更新的跨度不算一次会话）。
  let longestSessionMs = 0;

  const active = sessions.filter(function (s) {
    if (!s || typeof s.id !== "string") return false;
    const t = s.time || {};
    const seen = Math.max(t.updated || 0, t.created || 0);
    return seen === 0 || seen >= cutoff;
  });

  // days: { "YYYY-MM-DD": { tokens, turns, models: { [modelKey]: tokens } } }
  const days = {};
  // 今日按小时桶（0–23 时），供「今日」趋势图使用；只累计当天消息。
  const hours = [];
  for (let h = 0; h < 24; h++) hours.push({ tokens: 0, models: {} });
  const todayKey = fmt.dayKey(now);
  let scanned = 0;
  let failed = 0;
  let lastError = null;
  let index = 0;

  function sink(m, created, type) {
    const key = fmt.dayKey(created);
    let day = days[key];
    if (!day) day = days[key] = { tokens: 0, turns: 0, models: {} };
    const total = fmt.totalTokens(m.tokens);
    day.tokens += total;
    if (type === "assistant") day.turns += 1;
    const ref = m.model || (m.modelID ? { providerID: m.providerID, id: m.modelID } : null);
    const name = ref && (ref.id || ref.providerID) ? modelName(ref) : "unknown";
    day.models[name] = (day.models[name] || 0) + total;
    if (key === todayKey) {
      const bucket = hours[fmt.hourOf(created)];
      bucket.tokens += total;
      bucket.models[name] = (bucket.models[name] || 0) + total;
    }
  }

  async function worker() {
    while (index < active.length) {
      const session = active[index++];
      const times = [];
      const onCreated = function (created) {
        times.push(created);
      };
      try {
        await collectSessionMessages(request, session.id, "assistant", cutoff, sink, onCreated);
        await collectSessionMessages(request, session.id, "compaction", cutoff, sink, onCreated);
        scanned++;
        times.sort(function (a, b) { return a - b; });
        let start = 0;
        for (let i = 1; i <= times.length; i++) {
          if (i === times.length || times[i] - times[i - 1] > SESSION_GAP_MS) {
            const span = times[i - 1] - times[start];
            if (span > longestSessionMs) longestSessionMs = span;
            start = i;
          }
        }
      } catch (e) {
        failed++;
        lastError = e;
      }
    }
  }

  const workers = [];
  const count = Math.min(CONCURRENCY, active.length);
  for (let i = 0; i < count; i++) workers.push(worker());
  await Promise.all(workers);

  if (active.length > 0 && scanned === 0) {
    throw lastError || new Error("无法读取会话消息");
  }
  return {
    days: days,
    hours: hours,
    sessions: active.length,
    scanned: scanned,
    failed: failed,
    longestSessionMs: longestSessionMs,
  };
}

module.exports = {
  buildStatsPath: buildStatsPath,
  modelName: modelName,
  loadStats: loadStats,
  listSessions: listSessions,
  loadHeatmap: loadHeatmap,
};
