"use strict";

// 纯函数：数字/日期格式化、活动热力图网格、趋势数据与折线几何，供 init.js 和测试共用。

const DAY_MS = 86400000;
const HEATMAP_DAYS = 365;
const HEAT_WEEKS = 52;

const CHART_COLORS = {
  light: ["#0b7fff", "#1e8a3e", "#9e77ed", "#e03131", "#e07b00", "#0aa7a7"],
  dark: ["#4099ff", "#46bf72", "#7b5ce5", "#ff5c5c", "#ff8a30", "#42c8c8"],
};

// 1..4 级色阶（0 级由主题的 surface-2 承担）。
const HEAT_COLORS = {
  light: ["#cfe4ff", "#a7cbfe", "#6ba6fa", "#2f7be0"],
  dark: ["#22354e", "#2b4c78", "#3567a8", "#6fa9ee"],
};

function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

// 宿主 JS 引擎的 Date 按 UTC 运行；用宿主 System.UtcOffset(ms)（秒）把时间戳换算成本地时间，
// 之后一律用 getUTC* 取本地年月日时分（在标准 Node 与宿主引擎里行为一致）。
let utcOffsetFn = null;
let offsetCache = {};

function setUtcOffsetProvider(fn) {
  utcOffsetFn = typeof fn === "function" ? fn : null;
  offsetCache = {};
}

function offsetMsAt(ms) {
  if (!utcOffsetFn) return 0;
  const bucket = Math.floor(ms / DAY_MS);
  let v = offsetCache[bucket];
  if (v === undefined) {
    let sec = 0;
    try {
      sec = Number(utcOffsetFn(ms));
    } catch (e) {
      sec = 0;
    }
    if (!isFinite(sec)) sec = 0;
    v = sec * 1000;
    if (Object.keys(offsetCache).length >= 512) offsetCache = {};
    offsetCache[bucket] = v;
  }
  return v;
}

function localMs(ms) {
  const t = Number(ms) || 0;
  return t + offsetMsAt(t);
}

function dayKey(ms) {
  const d = new Date(localMs(ms));
  return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate());
}

function hourOf(ms) {
  return new Date(localMs(ms)).getUTCHours();
}

function startOfDay(ms) {
  const t = Number(ms) || 0;
  const d = new Date(localMs(t));
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - offsetMsAt(t);
}

function addDays(ms, n) {
  const t = Number(ms) || 0;
  const d = new Date(localMs(t));
  const wall = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + n);
  return wall - offsetMsAt(wall - offsetMsAt(t));
}

function groupInt(n) {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function trimZeros(s) {
  return s.indexOf(".") >= 0 ? s.replace(/\.?0+$/, "") : s;
}

function int(n) {
  return groupInt(Number(n) || 0);
}

function tokens(n) {
  let v = Number(n) || 0;
  if (v < 0) return "-" + tokens(-v);
  if (v >= 1e12) return trimZeros((v / 1e12).toFixed(2)) + " 万亿";
  if (v >= 1e8) return trimZeros((v / 1e8).toFixed(2)) + " 亿";
  if (v >= 1e4) return trimZeros((v / 1e4).toFixed(1)) + " 万";
  return groupInt(v);
}

function money(n) {
  const v = Number(n) || 0;
  if (v === 0) return "$0.00";
  if (v > 0 && v < 0.01) return "<$0.01";
  return "$" + v.toFixed(2);
}

// 传入 0..100 的百分数。
function percentValue(n) {
  return trimZeros((Number(n) || 0).toFixed(1)) + "%";
}

// 传入 0..1 的占比（ZCode 口径：>=10% 取整，否则保留一位小数）。
function sharePercent(share) {
  const s = Number(share) || 0;
  const p = s * 100;
  return (s >= 0.1 ? String(Math.round(p)) : String(Math.round(p * 10) / 10)) + "%";
}

function dateTime(ms) {
  const d = new Date(localMs(ms));
  return dayKey(ms) + " " + pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes());
}

function clock(ms) {
  const d = new Date(localMs(ms));
  return pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes());
}

function fullDate(ms) {
  const d = new Date(localMs(ms));
  return d.getUTCFullYear() + "年" + (d.getUTCMonth() + 1) + "月" + d.getUTCDate() + "日";
}

function monthDay(ms) {
  const d = new Date(localMs(ms));
  return (d.getUTCMonth() + 1) + "月" + d.getUTCDate() + "日";
}

function durationText(ms) {
  const mins = Math.max(0, Math.floor((Number(ms) || 0) / 60000));
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d === 0 && h === 0) return m + " 分钟";
  const parts = [];
  if (d > 0) parts.push(d + " 天");
  if (h > 0) parts.push(h + " 小时");
  if (m > 0) parts.push(m + " 分");
  return parts.join(" ");
}

function totalTokens(t) {
  if (!t) return 0;
  const c = t.cache || {};
  return (t.input || 0) + (t.output || 0) + (t.reasoning || 0) + (c.read || 0) + (c.write || 0);
}

// 0..100：缓存读 / (输入 + 缓存读 + 缓存写)，与官方 `opencode stats` 的 cached input 一致。
function cacheHitRate(t) {
  if (!t) return 0;
  const c = t.cache || {};
  const denominator = (t.input || 0) + (c.read || 0) + (c.write || 0);
  return denominator > 0 ? ((c.read || 0) / denominator) * 100 : 0;
}

function chartColors(dark) {
  return (dark ? CHART_COLORS.dark : CHART_COLORS.light).slice();
}

function heatColors(dark) {
  return (dark ? HEAT_COLORS.dark : HEAT_COLORS.light).slice();
}

// 把 #rrggbb 颜色按 amount（0..1）向白色提亮，用于 hover 高亮。
function lightenHex(hex, amount) {
  let h = String(hex || "").replace("#", "");
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return hex;
  const n = parseInt(h, 16);
  const k = Math.max(0, Math.min(1, Number(amount) || 0));
  function chan(v) {
    const c = Math.round(v + (255 - v) * k);
    return (c < 16 ? "0" : "") + c.toString(16);
  }
  return "#" + chan((n >> 16) & 255) + chan((n >> 8) & 255) + chan(n & 255);
}

// "provider/id" → "id"；同 id 不同 provider 由 modelLabels 还原为全名。
function shortModelName(key) {
  if (!key || key === "unknown") return "未知模型";
  const s = String(key);
  const i = s.indexOf("/");
  return i >= 0 ? s.slice(i + 1) : s;
}

function modelLabels(keys) {
  const list = keys || [];
  const counts = {};
  list.forEach(function (k) {
    const short = shortModelName(k);
    counts[short] = (counts[short] || 0) + 1;
  });
  const out = {};
  list.forEach(function (k) {
    const short = shortModelName(k);
    out[k] = counts[short] > 1 ? k : short;
  });
  return out;
}

function heatLevel(value, max) {
  const v = Number(value) || 0;
  const m = Number(max) || 0;
  if (v <= 0 || m <= 0) return 0;
  return Math.min(4, Math.max(1, Math.ceil((v / m) * 4)));
}

// 每周/累计视图：一列 7 个格子里从底部向上填充的格数。
function heatFill(value, max) {
  const v = Number(value) || 0;
  const m = Number(max) || 0;
  if (v <= 0 || m <= 0) return 0;
  return Math.min(7, Math.max(1, Math.ceil((v / m) * 7)));
}

// 最近 52 个自然周（第一行周日），锚定包含每月 1 日的那一列，最多显示最近 12 个月份。
// dayStats: { "YYYY-MM-DD": { tokens, turns, models: { [key]: tokens } } }。
function buildActivityGrid(nowMs, dayStats) {
  const totals = dayStats || {};
  const end = startOfDay(nowMs);
  const endDow = new Date(localMs(end)).getUTCDay(); // 0 = 周日
  const currentWeekStart = addDays(end, -endDow);
  const firstStart = addDays(currentWeekStart, -(HEAT_WEEKS - 1) * 7);

  const weeks = [];
  const weeklyTokens = [];
  const weeklyTurns = [];
  let maxDaily = 0;

  for (let w = 0; w < HEAT_WEEKS; w++) {
    const week = [];
    let wt = 0;
    let wr = 0;
    for (let r = 0; r < 7; r++) {
      const dateMs = addDays(firstStart, w * 7 + r);
      const key = dayKey(dateMs);
      const rec = totals[key] || null;
      const t = rec && typeof rec.tokens === "number" ? rec.tokens : 0;
      const turns = rec && typeof rec.turns === "number" ? rec.turns : 0;
      week.push({ key: key, dateMs: dateMs, tokens: t, turns: turns, future: dateMs > end });
      wt += t;
      wr += turns;
      if (t > maxDaily) maxDaily = t;
    }
    weeks.push(week);
    weeklyTokens.push(wt);
    weeklyTurns.push(wr);
  }

  const cumTokens = [];
  const cumTurns = [];
  let ct = 0;
  let cr = 0;
  for (let w = 0; w < HEAT_WEEKS; w++) {
    ct += weeklyTokens[w];
    cr += weeklyTurns[w];
    cumTokens.push(ct);
    cumTurns.push(cr);
  }

  const labels = [];
  for (let w = 0; w < HEAT_WEEKS; w++) {
    const week = weeks[w];
    let anchor = week[0];
    for (let r = 0; r < 7; r++) {
      if (!week[r].future && new Date(localMs(week[r].dateMs)).getUTCDate() === 1) {
        anchor = week[r];
        break;
      }
    }
    const d = new Date(localMs(anchor.dateMs));
    const monthKey = d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1);
    const last = labels[labels.length - 1];
    if (last && last.key === monthKey) last.span += 1;
    else labels.push({ key: monthKey, text: (d.getUTCMonth() + 1) + "月", span: 1 });
  }
  const hidden = Math.max(0, labels.length - 12);
  for (let i = 0; i < hidden; i++) labels[i].text = "";

  let longestStreak = 0;
  let streakRun = 0;
  for (let w = 0; w < HEAT_WEEKS; w++) {
    for (let r = 0; r < 7; r++) {
      const cell = weeks[w][r];
      if (cell.future) continue;
      if (cell.tokens > 0) {
        streakRun++;
        if (streakRun > longestStreak) longestStreak = streakRun;
      } else {
        streakRun = 0;
      }
    }
  }

  // 当前连续：从今天往前数连续有 Token 的本地天数；今天还没有用量时从昨天开始（今天未用不算断）。
  // 与热力图/趋势同一消息扫描口径；stats API 的 streak 口径不同，可能把最长连续当成 streak。
  let currentStreak = 0;
  const todayRec = totals[dayKey(end)];
  let cursor = todayRec && todayRec.tokens > 0 ? end : addDays(end, -1);
  for (let i = 0; i < HEAT_WEEKS * 7; i++) {
    const rec = totals[dayKey(cursor)];
    if (!(rec && typeof rec.tokens === "number" && rec.tokens > 0)) break;
    currentStreak++;
    cursor = addDays(cursor, -1);
  }

  return {
    weeks: weeks,
    months: labels,
    weeklyTokens: weeklyTokens,
    weeklyTurns: weeklyTurns,
    cumTokens: cumTokens,
    cumTurns: cumTurns,
    maxDaily: maxDaily,
    maxWeekly: Math.max.apply(null, weeklyTokens),
    maxCum: cumTokens[HEAT_WEEKS - 1] || 0,
    longestStreak: longestStreak,
    currentStreak: currentStreak,
  };
}

// 7d/30d：最近 N 天每日；all：最近 12 个自然月按月聚合。
function buildTrend(range, nowMs, dayStats, hours) {
  const totals = dayStats || {};
  const end = startOfDay(nowMs);

  if (range === "all") {
    const nowD = new Date(localMs(end));
    const months = [];
    for (let k = 11; k >= 0; k--) {
      const md = new Date(Date.UTC(nowD.getUTCFullYear(), nowD.getUTCMonth() - k, 1));
      months.push({
        key: md.getUTCFullYear() + "-" + pad2(md.getUTCMonth() + 1),
        label: (md.getUTCMonth() + 1) + "月",
        fullLabel: md.getUTCFullYear() + "年" + (md.getUTCMonth() + 1) + "月",
        total: 0,
        models: {},
      });
    }
    const byKey = {};
    months.forEach(function (m) { byKey[m.key] = m; });
    Object.keys(totals).forEach(function (dayK) {
      const bucket = byKey[String(dayK).slice(0, 7)];
      const rec = totals[dayK];
      if (!bucket || !rec) return;
      bucket.total += rec.tokens || 0;
      const models = rec.models || {};
      Object.keys(models).forEach(function (mk) {
        bucket.models[mk] = (bucket.models[mk] || 0) + (models[mk] || 0);
      });
    });
    return { title: "每月 Token 趋势图", points: months };
  }

  if (range === "today") {
    const key = dayKey(end);
    const d = new Date(localMs(end));
    const label = d.getUTCMonth() + 1 + "月" + d.getUTCDate() + "日";
    // 有按小时数据时画当天 0–23 时的小时趋势；没有时退回单点。
    if (hours && hours.length === 24) {
      const hourly = [];
      for (let h = 0; h < 24; h++) {
        const rec = hours[h] || null;
        hourly.push({
          key: String(h),
          label: h + "时",
          fullLabel: label + " " + pad2(h) + ":00",
          total: rec ? rec.tokens || 0 : 0,
          models: rec && rec.models ? rec.models : {},
        });
      }
      return { title: "今日 Token 趋势图", points: hourly };
    }
    const rec = totals[key] || null;
    return {
      title: "今日 Token 趋势图",
      points: [
        {
          key: key,
          label: label,
          fullLabel: label,
          total: rec ? rec.tokens || 0 : 0,
          models: rec && rec.models ? rec.models : {},
        },
      ],
    };
  }

  const n = range === "7d" ? 7 : 30;
  const points = [];
  for (let i = n - 1; i >= 0; i--) {
    const dateMs = addDays(end, -i);
    const key = dayKey(dateMs);
    const rec = totals[key] || null;
    const d = new Date(localMs(dateMs));
    const label = (d.getUTCMonth() + 1) + "月" + d.getUTCDate() + "日";
    points.push({
      key: key,
      label: label,
      fullLabel: label,
      total: rec ? rec.tokens || 0 : 0,
      models: rec && rec.models ? rec.models : {},
    });
  }
  return { title: "每日 Token 趋势图", points: points };
}

// 汇总区间内的模型用量；超过 limit 个模型时把尾部合并为"其他模型"（other: true）。
function rankModels(points, limit) {
  const max = limit || 6;
  const sum = {};
  let total = 0;
  (points || []).forEach(function (p) {
    const models = p && p.models ? p.models : {};
    Object.keys(models).forEach(function (k) {
      const v = Number(models[k]) || 0;
      if (v <= 0) return;
      sum[k] = (sum[k] || 0) + v;
      total += v;
    });
  });
  const ranked = Object.keys(sum)
    .map(function (k) { return { key: k, tokens: sum[k] }; })
    .sort(function (a, b) {
      if (b.tokens !== a.tokens) return b.tokens - a.tokens;
      return a.key < b.key ? -1 : 1;
    });
  const shown = ranked.slice(0, max).map(function (m) {
    return { key: m.key, tokens: m.tokens, share: total > 0 ? m.tokens / total : 0 };
  });
  if (ranked.length > max) {
    let other = 0;
    for (let i = max; i < ranked.length; i++) other += ranked[i].tokens;
    shown.push({ key: "__other__", tokens: other, share: total > 0 ? other / total : 0, other: true });
  }
  return shown;
}

// 估算文本宽度（px）：CJK 等宽字符按字号，ASCII 按 0.6 字号（与原型 textWidth 一致）。
function textWidth(str, size) {
  let w = 0;
  for (let k = 0; k < str.length; k++) {
    w += str.charCodeAt(k) > 255 ? size : size * 0.6;
  }
  return w;
}

// X 轴刻度：按标签估算宽度与点间距避让（保留首尾），避免标签互相重叠。
function pickAxisTicks(points, xs, fontSize, minGap) {
  const n = points && points.length ? points.length : 0;
  if (n <= 0 || !xs || xs.length < n) return [];
  if (n === 1) return [0];
  const size = fontSize || 11;
  const gap = minGap || 14;
  const widths = points.map(function (p) {
    return textWidth(String((p && p.label) || ""), size);
  });
  const keep = [0];
  let lastEdge = xs[0] + widths[0] / 2;
  for (let k = 1; k < n - 1; k++) {
    const left = xs[k] - widths[k] / 2;
    if (left >= lastEdge + gap) {
      keep.push(k);
      lastEdge = xs[k] + widths[k] / 2;
    }
  }
  const lastLeft = xs[n - 1] - widths[n - 1] / 2;
  while (keep.length > 1) {
    const top = keep[keep.length - 1];
    if (xs[top] + widths[top] / 2 + gap <= lastLeft) break;
    keep.pop();
  }
  keep.push(n - 1);
  return keep;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

// 单调三次 Hermite（Fritsch–Carlson/PCHIP）切线：C1 连续、不过冲，极值点切线为 0（峰顶圆滑而不是尖角）。
function monotoneTangents(points) {
  const n = points ? points.length : 0;
  const m = [];
  if (n === 0) return m;
  if (n === 1) {
    m.push(0);
    return m;
  }
  const d = [];
  for (let i = 0; i < n - 1; i++) {
    const h = points[i + 1].x - points[i].x;
    d.push(h !== 0 ? (points[i + 1].y - points[i].y) / h : 0);
  }
  m.push(d[0]);
  for (let i = 1; i < n - 1; i++) {
    const a = d[i - 1];
    const b = d[i];
    if (a * b <= 0) {
      m.push(0);
    } else {
      const hPrev = points[i].x - points[i - 1].x;
      const hNext = points[i + 1].x - points[i].x;
      const w1 = 2 * hNext + hPrev;
      const w2 = hNext + 2 * hPrev;
      const denom = w1 / a + w2 / b;
      m.push(denom !== 0 ? (w1 + w2) / denom : 0);
    }
  }
  m.push(d[n - 2]);
  return m;
}

// 每段的 Bezier 控制点 [c1x, c1y, c2x, c2y]（单调三次 Hermite 转 cubic Bezier）。
function monotoneBezierControls(points) {
  const n = points ? points.length : 0;
  const out = [];
  if (n < 2) return out;
  const m = monotoneTangents(points);
  for (let i = 0; i < n - 1; i++) {
    const p1 = points[i];
    const p2 = points[i + 1];
    const h = p2.x - p1.x;
    out.push([
      p1.x + h / 3,
      p1.y + (m[i] * h) / 3,
      p2.x - h / 3,
      p2.y - (m[i + 1] * h) / 3,
    ]);
  }
  return out;
}

// 经过各点的单调平滑曲线（SVG path d），切线连续且不会超出相邻点的值域。
function smoothPath(points, topY, bottomY) {
  if (!points || points.length === 0) return "";
  if (points.length === 1) {
    const p = points[0];
    return "M" + p.x.toFixed(2) + " " + p.y.toFixed(2) + " L" + (p.x + 0.01).toFixed(2) + " " + p.y.toFixed(2);
  }
  const controls = monotoneBezierControls(points);
  let d = "M" + points[0].x.toFixed(2) + " " + points[0].y.toFixed(2);
  for (let k = 0; k < points.length - 1; k++) {
    const c = controls[k];
    const p2 = points[k + 1];
    d += " C" + c[0].toFixed(2) + " " + c[1].toFixed(2) + " " + c[2].toFixed(2) + " " + c[3].toFixed(2) + " " + p2.x.toFixed(2) + " " + p2.y.toFixed(2);
  }
  return d;
}

// 折线绘制动画：按 progress 0..1 截取从头到当前比例的点列。
function trimCurve(points, progress) {
  const p = Math.max(0, Math.min(1, Number(progress) || 0));
  if (p <= 0 || !points || points.length < 2) return [];
  if (p >= 1) return points.slice();
  const segs = points.length - 1;
  const exact = p * segs;
  const idx = Math.min(segs - 1, Math.floor(exact));
  const frac = exact - idx;
  const out = points.slice(0, idx + 1);
  const a = points[idx];
  const b = points[idx + 1];
  out.push({ x: a.x + (b.x - a.x) * frac, y: a.y + (b.y - a.y) * frac });
  return out;
}

module.exports = {
  DAY_MS: DAY_MS,
  HEATMAP_DAYS: HEATMAP_DAYS,
  HEAT_WEEKS: HEAT_WEEKS,
  pad2: pad2,
  setUtcOffsetProvider: setUtcOffsetProvider,
  dayKey: dayKey,
  hourOf: hourOf,
  startOfDay: startOfDay,
  addDays: addDays,
  int: int,
  tokens: tokens,
  money: money,
  percentValue: percentValue,
  sharePercent: sharePercent,
  dateTime: dateTime,
  clock: clock,
  fullDate: fullDate,
  monthDay: monthDay,
  durationText: durationText,
  totalTokens: totalTokens,
  cacheHitRate: cacheHitRate,
  chartColors: chartColors,
  heatColors: heatColors,
  lightenHex: lightenHex,
  shortModelName: shortModelName,
  modelLabels: modelLabels,
  heatLevel: heatLevel,
  heatFill: heatFill,
  buildActivityGrid: buildActivityGrid,
  buildTrend: buildTrend,
  rankModels: rankModels,
  textWidth: textWidth,
  pickAxisTicks: pickAxisTicks,
  monotoneBezierControls: monotoneBezierControls,
  smoothPath: smoothPath,
  trimCurve: trimCurve,
};
