"use strict";

// 通过注入的 request(method, path) 读取 OpenCode 本地服务：
//  - 汇总区间：GET /api/experimental/session/stats?tools=none[&from=...]
//  - 每日明细：GET /api/session 列表 → 逐会话 assistant/compaction 消息，按本地日累加
//    Token、assistant 轮数，以及按模型的 Token（同一次扫描，不额外发请求）。
//  - 扫描结果可缓存：按会话记录水位与活动分段，下次只拉增量消息。

const fmt = require("./format.js");

const DAY_MS = fmt.DAY_MS;
const HEATMAP_DAYS = fmt.HEATMAP_DAYS;
const MESSAGE_PAGE = 200; // 消息列表 limit 上限为 200
const SESSION_PAGE = 1000;
const MAX_SESSION_PAGES = 50;
const MAX_MESSAGE_PAGES = 100;
const CONCURRENCY = 10;
const SESSION_GAP_MS = 60 * 60 * 1000; // 超过 1 小时无消息视为新的一次会话，不把隔天续聊算成一次
const HEAT_CACHE_VERSION = 1;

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

function emptyHours() {
  const hours = [];
  for (let h = 0; h < 24; h++) hours.push({ tokens: 0, models: {} });
  return hours;
}

function validSessionCache(rec) {
  return !!(
    rec &&
    typeof rec === "object" &&
    typeof rec.seen === "number" &&
    typeof rec.watermark === "number" &&
    Array.isArray(rec.segments)
  );
}

function isHeatCache(cache) {
  if (
    !(
      cache &&
      cache.v === HEAT_CACHE_VERSION &&
      cache.days &&
      typeof cache.days === "object" &&
      cache.perSession &&
      typeof cache.perSession === "object" &&
      Array.isArray(cache.hours) &&
      cache.hours.length === 24
    )
  ) {
    return false;
  }
  const ids = Object.keys(cache.perSession);
  for (let i = 0; i < ids.length; i++) {
    if (!validSessionCache(cache.perSession[ids[i]])) return false;
  }
  return true;
}

function cloneDay(day) {
  const models = {};
  const src = day && day.models ? day.models : {};
  Object.keys(src).forEach(function (k) {
    models[k] = src[k];
  });
  return {
    tokens: day && typeof day.tokens === "number" ? day.tokens : 0,
    turns: day && typeof day.turns === "number" ? day.turns : 0,
    models: models,
  };
}

function cloneHours(hours) {
  const out = emptyHours();
  for (let h = 0; h < 24; h++) {
    const rec = hours[h];
    if (!rec) continue;
    out[h].tokens = typeof rec.tokens === "number" ? rec.tokens : 0;
    const models = rec.models || {};
    Object.keys(models).forEach(function (k) {
      out[h].models[k] = models[k];
    });
  }
  return out;
}

// 只保留 cutoff 之后的活动分段；跨 cutoffs 的分段起点夹到 cutoff（误差不超过 1 小时，仅影响极少数边界会话）。
function pruneSegments(segments, cutoff) {
  const out = [];
  (segments || []).forEach(function (seg) {
    if (!Array.isArray(seg) || seg.length < 2) return;
    const s = seg[0];
    const e = seg[1];
    if (typeof s !== "number" || typeof e !== "number" || e < cutoff) return;
    out.push([Math.max(s, cutoff), e]);
  });
  return out;
}

function segmentsFromTimes(times) {
  if (!times || times.length === 0) return [];
  const sorted = times.slice().sort(function (a, b) {
    return a - b;
  });
  const segs = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] - prev > SESSION_GAP_MS) {
      segs.push([start, prev]);
      start = sorted[i];
    }
    prev = sorted[i];
  }
  segs.push([start, prev]);
  return segs;
}

// 新消息时间都晚于旧水位（>= 旧分段末尾）；按时间顺序接到最后一段或另起一段。
function mergeSegments(segments, times) {
  const segs = [];
  (segments || []).forEach(function (seg) {
    segs.push([seg[0], seg[1]]);
  });
  if (!times || times.length === 0) return segs;
  const sorted = times.slice().sort(function (a, b) {
    return a - b;
  });
  sorted.forEach(function (t) {
    if (segs.length === 0) {
      segs.push([t, t]);
      return;
    }
    const last = segs[segs.length - 1];
    if (t >= last[1] && t - last[1] <= SESSION_GAP_MS) {
      last[1] = t;
    } else if (t > last[1]) {
      segs.push([t, t]);
    }
  });
  return segs;
}

function longestOfSegments(segments) {
  let max = 0;
  (segments || []).forEach(function (seg) {
    const span = seg[1] - seg[0];
    if (span > max) max = span;
  });
  return max;
}

// 倒序翻页收集 cutoff 之后、stopAt 之后的消息。后续页只带 type + cursor（带 order 会被服务端拒绝）。
async function collectMessages(request, sessionId, type, cutoff, stopAt) {
  const base = "/api/session/" + encodeURIComponent(sessionId) + "/message?type=" + type;
  let path = base + "&limit=" + MESSAGE_PAGE + "&order=desc";
  const out = [];
  for (let page = 0; page < MAX_MESSAGE_PAGES; page++) {
    const body = await fetchBody(request, path);
    const batch = Array.isArray(body.data) ? body.data : [];
    let reachedOld = false;
    for (let i = 0; i < batch.length; i++) {
      const m = batch[i];
      const created = m && m.time && typeof m.time.created === "number" ? m.time.created : 0;
      if (!created) continue;
      if (created < cutoff || (stopAt && created <= stopAt)) {
        reachedOld = true;
        continue;
      }
      const hasTokens = !!m.tokens;
      let model = "";
      if (hasTokens) {
        const ref = m.model || (m.modelID ? { providerID: m.providerID, id: m.modelID } : null);
        model = ref && (ref.id || ref.providerID) ? modelName(ref) : "unknown";
      }
      out.push({
        created: created,
        total: hasTokens ? fmt.totalTokens(m.tokens) : 0,
        tokens: hasTokens,
        model: model,
        type: type,
      });
    }
    const next = body.cursor && body.cursor.next;
    if (reachedOld || !next) break;
    path = base + "&cursor=" + encodeURIComponent(next);
  }
  return out;
}

async function loadHeatmap(request, options) {
  const opts = options || {};
  const now = opts.now || Date.now();
  const cutoff = now - HEATMAP_DAYS * DAY_MS;
  const cutoffKey = fmt.dayKey(cutoff);
  const todayKey = fmt.dayKey(now);
  let cache = isHeatCache(opts.cache) ? opts.cache : null;
  const sessions = await listSessions(request);
  const sessionById = {};
  sessions.forEach(function (s) {
    if (s && typeof s.id === "string") sessionById[s.id] = s;
  });

  // 缓存里有会话被删除，或某会话 updated 倒退（如恢复备份）：全量重建，避免残留/重复统计。
  if (cache) {
    const cachedIds = Object.keys(cache.perSession);
    for (let i = 0; i < cachedIds.length; i++) {
      const id = cachedIds[i];
      const listed = sessionById[id];
      if (!listed) {
        cache = null;
        break;
      }
      const t = listed.time || {};
      const seen = Math.max(t.updated || 0, t.created || 0);
      if (seen < cache.perSession[id].seen) {
        cache = null;
        break;
      }
    }
  }

  const active = sessions.filter(function (s) {
    if (!s || typeof s.id !== "string") return false;
    const t = s.time || {};
    const seen = Math.max(t.updated || 0, t.created || 0);
    return seen === 0 || seen >= cutoff;
  });

  // 从缓存恢复：按 cutoffs 清理过期日桶与今日小时桶；只复用结构合法的会话缓存。
  const days = {};
  let hours = emptyHours();
  const prevSessions = {};
  if (cache) {
    Object.keys(cache.days).forEach(function (key) {
      if (key >= cutoffKey) days[key] = cloneDay(cache.days[key]);
    });
    if (cache.hoursDay === todayKey) hours = cloneHours(cache.hours);
    Object.keys(cache.perSession).forEach(function (id) {
      const rec = cache.perSession[id];
      if (validSessionCache(rec)) prevSessions[id] = rec;
    });
  }

  function sinkEvent(ev) {
    if (!ev.tokens) return;
    const key = fmt.dayKey(ev.created);
    let day = days[key];
    if (!day) day = days[key] = { tokens: 0, turns: 0, models: {} };
    day.tokens += ev.total;
    if (ev.type === "assistant") day.turns += 1;
    day.models[ev.model] = (day.models[ev.model] || 0) + ev.total;
    if (key === todayKey) {
      const bucket = hours[fmt.hourOf(ev.created)];
      bucket.tokens += ev.total;
      bucket.models[ev.model] = (bucket.models[ev.model] || 0) + ev.total;
    }
  }

  // 先分流：seen 未变的会话直接用缓存分段；其余会话并行增量拉取（assistant + compaction 同时发）。
  const perSession = {};
  const pending = [];
  active.forEach(function (session) {
    const t = session.time || {};
    const seen = Math.max(t.updated || 0, t.created || 0);
    const prev = prevSessions[session.id] || null;
    if (prev && prev.seen === seen) {
      perSession[session.id] = {
        seen: seen,
        watermark: prev.watermark,
        segments: pruneSegments(prev.segments, cutoff),
      };
    } else {
      pending.push({ session: session, seen: seen, prev: prev });
    }
  });

  let scanned = 0;
  let failed = 0;
  let lastError = null;
  let index = 0;

  async function worker() {
    while (index < pending.length) {
      const job = pending[index++];
      const session = job.session;
      const prev = job.prev;
      const stopAt = prev ? prev.watermark : 0;
      try {
        const results = await Promise.all([
          collectMessages(request, session.id, "assistant", cutoff, stopAt),
          collectMessages(request, session.id, "compaction", cutoff, stopAt),
        ]);
        const events = results[0].concat(results[1]);
        events.forEach(sinkEvent);
        const baseSegs = prev ? pruneSegments(prev.segments, cutoff) : [];
        const times = events.map(function (ev) {
          return ev.created;
        });
        let maxTime = 0;
        for (let i = 0; i < times.length; i++) {
          if (times[i] > maxTime) maxTime = times[i];
        }
        perSession[session.id] = {
          seen: job.seen,
          // 会话 updated 也作为水位：只增用户消息导致的 updated 变化不会反复拉消息列表。
          watermark: Math.max(stopAt, job.seen, maxTime),
          segments: mergeSegments(baseSegs, times),
        };
        scanned++;
      } catch (e) {
        failed++;
        lastError = e;
        // 失败时保留旧缓存条目（seen 保持旧值），下次仍会重试；千万不能让新扫描重复计入旧数据。
        if (prev) {
          perSession[session.id] = {
            seen: prev.seen,
            watermark: prev.watermark,
            segments: pruneSegments(prev.segments, cutoff),
          };
        }
      }
    }
  }

  const workers = [];
  const count = Math.min(CONCURRENCY, pending.length);
  for (let i = 0; i < count; i++) workers.push(worker());
  await Promise.all(workers);

  const covered = Object.keys(perSession).length;
  if (active.length > 0 && covered === 0) {
    throw lastError || new Error("无法读取会话消息");
  }

  // 最长会话：所有缓存/新扫会话的活动分段里，相邻消息间隔不超过 1 小时的最长时段。
  let longestSessionMs = 0;
  Object.keys(perSession).forEach(function (id) {
    const span = longestOfSegments(perSession[id].segments);
    if (span > longestSessionMs) longestSessionMs = span;
  });

  return {
    v: HEAT_CACHE_VERSION,
    days: days,
    hours: hours,
    hoursDay: todayKey,
    sessions: active.length,
    scanned: scanned,
    failed: failed,
    longestSessionMs: longestSessionMs,
    perSession: perSession,
    savedAt: now,
  };
}

module.exports = {
  HEAT_CACHE_VERSION: HEAT_CACHE_VERSION,
  isHeatCache: isHeatCache,
  buildStatsPath: buildStatsPath,
  modelName: modelName,
  loadStats: loadStats,
  listSessions: listSessions,
  loadHeatmap: loadHeatmap,
};
