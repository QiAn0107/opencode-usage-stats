"use strict";

// 模拟宿主自检 + 对照 test/contract-2.7.0.json 的契约校验。
// 运行：node test/selfcheck.js（任意 cwd 均可，插件文件按本脚本所在目录解析）。
const Module = require("module");
const path = require("path");
const assert = require("assert");

const ROOT = path.resolve(__dirname, "..");

// ---------- mock @opencode/ui ----------
const contractCheck = require("./contract-check-lib.js");
function node(t, props, children, content) {
  const arr = Array.isArray(children) ? children : children ? [children] : [];
  if (contractCheck) contractCheck.checkNode(t, props || {}, arr);
  return {
    t: t,
    p: props || {},
    c: arr,
    content: content,
  };
}
const ui = {};
["row", "col", "box", "frame", "spacer"].forEach(function (k) {
  ui[k] = function (a, b, c) {
    if (Array.isArray(b)) return node(k, a, b);
    if (Array.isArray(c)) return node(k, Object.assign({}, a, b), c);
    return node(k, Object.assign({}, a, b), []);
  };
});
ui.text = function (content, a, b) {
  return node("text", Object.assign({}, a, b), null, String(content));
};
ui.rich = function (items, a, b) {
  return node("rich", Object.assign({}, a, b), items);
};
ui.icon = function (name, a, b) {
  return node("icon", Object.assign({}, a, b), null, name);
};
ui.iconButton = function (p) { return node("iconButton", p); };
ui.button = function (p) { return node("button", p); };
ui.loader = function (p) { return node("loader", p); };
ui.divider = function (p) { return node("divider", p); };
ui.canvas = function (p, c) { return node("canvas", p, c || []); };
ui.tooltip = function (p, c) { return node("tooltip", p, c || []); };
ui.hex = function (c) { return { hex: c }; };
ui.segmented = function (p) { return node("segmented", p); };
ui.table = function (p) { return node("table", p); };
ui.badge = function (p) { return node("badge", p); };
ui.progressBar = function (p) { return node("progressBar", p); };
ui.progressCircle = function (p) { return node("progressCircle", p); };

// ---------- mock @opencode/plugin ----------
let setupFn = null;
const pluginMock = {
  defineWindow: function (fn) {
    setupFn = fn;
    return { __half: true };
  },
  defineApp: function () { return { __app: true }; },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "@opencode/ui") return ui;
  if (request === "@opencode/plugin") return pluginMock;
  return origLoad.apply(this, arguments);
};

// ---------- fake server ----------
const now = Date.now();
const todayNoon = new Date();
todayNoon.setHours(12, 0, 0, 0);
const tToday = todayNoon.getTime();
const tYesterday = tToday - 86400000;

function statsPayload(range) {
  return {
    sessions: range === "7d" ? 4 : 12,
    subagents: 1,
    prompts: range === "7d" ? 20 : 90,
    steps: range === "7d" ? 80 : 360,
    activeDays: range === "7d" ? 7 : 25,
    streak: 5,
    cost: range === "7d" ? 1.25 : 4.5,
    tokens: { input: 1000, output: 500, reasoning: 100, cache: { read: 5000, write: 200 } },
    models: [],
    range: { from: now - (range === "7d" ? 7 : 30) * 86400000, to: now },
  };
}

const sessions = [{ id: "s1", time: { created: tToday - 4 * 3600000, updated: tToday - 3600000 } }];
const msgs = [
  {
    type: "assistant",
    time: { created: tToday },
    tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 800, write: 20 } },
    model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
  },
  {
    type: "assistant",
    time: { created: tToday - 60000 },
    tokens: { input: 40, output: 20, reasoning: 0, cache: { read: 300, write: 5 } },
    model: { providerID: "openai", id: "gpt-5.1-codex" },
  },
];
const msgsY = [
  {
    type: "assistant",
    time: { created: tYesterday },
    tokens: { input: 60, output: 30, reasoning: 0, cache: { read: 500, write: 10 } },
    model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
  },
];

const pending = [];
const delays = [];
global.task = {
  spawn: function (fn) {
    const p = Promise.resolve().then(fn);
    pending.push(p);
    return p;
  },
  delay: function (ms, fn) {
    delays.push(fn);
  },
};
async function flush(rounds) {
  for (let r = 0; r < (rounds || 6); r++) {
    await Promise.all(pending.splice(0));
    while (delays.length) {
      const fns = delays.splice(0);
      fns.forEach(function (f) { f(); });
      await Promise.all(pending.splice(0));
    }
    await new Promise(function (res) { setTimeout(res, 5); });
  }
}

const server = {
  statsCalls: 0,
  statsPaths: [],
  sessionCalls: 0,
  messageCalls: 0,
  RequestAsync: async function (method, p) {
    if (server.failStats && p.startsWith("/api/experimental/session/stats")) {
      return { ok: false, status: 500, error: "boom" };
    }
    if (server.failHeat && p.startsWith("/api/session")) {
      return { ok: false, status: 500, error: "boom" };
    }
    if (p.startsWith("/api/experimental/session/stats")) {
      server.statsCalls++;
      server.statsPaths.push(p);
      const isAll = !/from=/.test(p);
      return { ok: true, json: { data: statsPayload(isAll ? "all" : "7d") } };
    }
    if (p.startsWith("/api/session?")) {
      server.sessionCalls++;
      return { ok: true, json: { data: sessions, cursor: null } };
    }
    const m = p.match(/^\/api\/session\/([^/]+)\/message\?type=([a-z]+)/);
    if (m) {
      server.messageCalls++;
      const type = m[2];
      const src = m[1] === "s1" ? msgs.concat(msgsY) : [];
      return { ok: true, json: { data: type === "assistant" ? src : [], cursor: null } };
    }
    return { ok: false, status: 404, error: "no route" };
  },
  Connected: { Connect: function (cb) { server._connected = cb; } },
};

// ---------- mock ctx ----------
let version = 0;
const changedSignal = {
  Version: function () { return version; },
  Fire: function () { version++; },
};
const appService = {
  _route: { kind: "home" },
  _routeCb: null,
  RouteChanged: { Connect: function (cb) { appService._routeCb = cb; } },
  Route: function () { return appService._route; },
};
const storeData = {};
const storeService = {
  Value: function (name, def) {
    return {
      Get: function () { return Object.prototype.hasOwnProperty.call(storeData, name) ? storeData[name] : def; },
      // mimic the host: values must be plain JSON data
      Set: function (v) { storeData[name] = JSON.parse(JSON.stringify(v)); },
      Version: function () { return 0; },
      Changed: { Connect: function () {} },
    };
  },
};
const ctx = {
  GetService: function (name) {
    if (name === "Server") return server;
    if (name === "Store") return storeService;
    if (name === "Layout") {
      return {
        OpenSettings: function (id) { ctx._opened = id; },
        Narrow: function () { return ctx._narrow === true; },
      };
    }
    if (name === "System") return { UtcOffset: function () { return 28800; } };
    if (name === "App") return appService;
    throw new Error("unknown service " + name);
  },
  CreateSignal: function () { return changedSignal; },
  Disposing: { Connect: function (cb) { ctx._dispose = cb; } },
  AddSettingsPage: function (p) { ctx._page = p; },
  AddSlot: function (s) { ctx._slot = s; },
};

require(path.join(ROOT, "init.js"));
assert.ok(setupFn, "defineWindow called");
setupFn(ctx);
// local-time conversion via injected System.UtcOffset (+08:00)
const fmtLocal = require(path.join(ROOT, "format.js"));
assert.strictEqual(fmtLocal.clock(Date.UTC(2026, 11, 30, 6, 22)), "14:22", "clock converts UTC to local +08:00");
assert.strictEqual(fmtLocal.dayKey(Date.UTC(2026, 11, 29, 17, 30)), "2026-12-30", "dayKey uses local date");
assert.strictEqual(fmtLocal.dateTime(Date.UTC(2026, 11, 29, 17, 30)), "2026-12-30 01:30", "dateTime local");
assert.strictEqual(fmtLocal.startOfDay(Date.UTC(2026, 11, 30, 6, 22)), Date.UTC(2026, 11, 29, 16, 0), "startOfDay local midnight");
assert.strictEqual(fmtLocal.addDays(fmtLocal.startOfDay(Date.UTC(2026, 11, 30, 6, 22)), 1), Date.UTC(2026, 11, 30, 16, 0), "addDays local");
assert.strictEqual(fmtLocal.fullDate(Date.UTC(2026, 11, 29, 17, 30)), "2026年12月30日", "fullDate local");
assert.strictEqual(fmtLocal.lightenHex("#000000", 1), "#ffffff", "lightenHex white");
assert.strictEqual(fmtLocal.lightenHex("#0b7fff", 0.16), "#3293ff", "lightenHex pads hex channels");
// axis ticks drop labels that would overlap by estimated text width, keeping first and last
const axisPts = [];
for (let i = 0; i < 10; i++) axisPts.push({ label: "12月30日" });
const axisXs = axisPts.map(function (_, i) { return 20 + i * 40; });
const axisKeep = fmtLocal.pickAxisTicks(axisPts, axisXs, 11, 14);
assert.strictEqual(axisKeep[0], 0, "axis keeps first tick");
assert.strictEqual(axisKeep[axisKeep.length - 1], 9, "axis keeps last tick");
const labelW = fmtLocal.textWidth("12月30日", 11);
for (let i = 1; i < axisKeep.length; i++) {
  assert.ok(
    axisXs[axisKeep[i]] - labelW / 2 >= axisXs[axisKeep[i - 1]] + labelW / 2 + 14,
    "axis ticks keep min gap " + axisKeep.join(",")
  );
}
assert.ok(axisKeep.length < axisPts.length, "axis drops overlapping labels");
const todayT = Date.UTC(2026, 11, 30, 6, 22);
const todayHours = [];
for (let h = 0; h < 24; h++) todayHours.push({ tokens: 0, models: {} });
todayHours[9] = { tokens: 42, models: { "p/m": 42 } };
const todayTrend = fmtLocal.buildTrend("today", todayT, {}, todayHours);
assert.strictEqual(todayTrend.points.length, 24, "today trend has 24 hourly points");
assert.strictEqual(todayTrend.points[9].label, "9时", "hourly point label");
assert.strictEqual(todayTrend.points[0].total, 0, "empty hour has zero tokens");
assert.strictEqual(todayTrend.points[9].total, 42, "hourly point tokens");
assert.strictEqual(todayTrend.points[9].fullLabel, "12月30日 09:00", "hourly point full label");
// monotone Hermite curve: peak tangent is horizontal and control points never overshoot the data range
const peakPts = [
  { x: 0, y: 100 },
  { x: 100, y: 8 },
  { x: 200, y: 188 },
];
const peakCtrl = fmtLocal.monotoneBezierControls(peakPts);
assert.strictEqual(peakCtrl.length, 2, "one control quad per segment");
assert.strictEqual(peakCtrl[0][3], 8, "left control at the peak is horizontal");
assert.strictEqual(peakCtrl[1][1], 8, "right control at the peak is horizontal");
assert.ok(
  peakCtrl.every(function (c) { return c[1] >= 8 && c[3] >= 8; }),
  "monotone controls stay within the point range"
);
assert.ok(ctx._page && ctx._page.id === "usage", "settings page registered");
assert.strictEqual(ctx._page.title, "用量统计");
assert.ok(ctx._slot && ctx._slot.id === "usage-entry");

// real host memo: same key+version skips build and returns the cached node
const memoCache = new Map();
let memoBuilds = 0;
function memo(key, ver, build) {
  const hit = memoCache.get(key);
  if (hit && hit.ver === ver) return hit.node;
  memoBuilds++;
  const node = build();
  memoCache.set(key, { ver: ver, node: node });
  return node;
}
const view = { dark: false, reducedMotion: false, Memo: memo };

function walk(n, fn, depth) {
  if (!n) return;
  fn(n, depth || 0);
  (n.c || []).forEach(function (ch) { walk(ch, fn, (depth || 0) + 1); });
}
function texts(root) {
  const out = [];
  walk(root, function (n) {
    if (n.t === "text") out.push(n.content);
    if (n.t === "rich") out.push(JSON.stringify(n.c));
    if (n.t === "button" && n.p && n.p.text) out.push(n.p.text);
    if (n.t === "badge" && n.p && n.p.text) out.push(n.p.text);
  });
  return out;
}
function find(root, pred) {
  let found = null;
  walk(root, function (n) {
    if (!found && pred(n)) found = n;
  });
  return found;
}
function clickLabel(root, label) {
  const n = find(root, function (x) {
    return x.p && (x.p.label === label || x.p.text === label) && typeof x.p.onPress === "function";
  });
  assert.ok(n, "click target " + label);
  n.p.onPress();
}

(async function () {
  // 1) initial render (empty state): full skeleton, schedules ensureFresh
  let tree = ctx._page.render(view);
  assert.ok(tree, "tree built before data");
  const skeletonTexts = texts(tree);
  assert.ok(skeletonTexts.includes("Token 活动"), "skeleton has heat card before data");
  assert.ok(skeletonTexts.includes("时间范围"), "skeleton has range row before data");
  assert.ok(skeletonTexts.includes("累计概览"), "skeleton has overview before data");
  assert.ok(skeletonTexts.includes("模型用量"), "skeleton has models card before data");
  assert.ok(skeletonTexts.includes("正在按天统计最近一年的 Token…"), "skeleton shows heat loading");
  await flush();
  // 2) render with data
  tree = ctx._page.render(view);
  let allTexts = texts(tree);
  assert.ok(allTexts.includes("累计 Token"), "summary label");
  assert.ok(allTexts.includes("峰值 Token"));
  const streakStat = find(tree, function (n) { return n.p && n.p.key === "s3"; });
  const streakVal = find(streakStat, function (n) { return n.t === "text" && n.p && n.p.key === "v"; });
  assert.strictEqual(streakVal && streakVal.content, "2 天", "current streak uses local-day message scan, not stats API streak");
  assert.ok(!allTexts.includes("5 天"), "stats API streak is not shown as current streak");
  assert.ok(allTexts.includes("Token 活动"));
  assert.ok(allTexts.includes("时间范围"));
  assert.ok(allTexts.includes("近 7 日") && allTexts.includes("全部"));
  assert.ok(allTexts.includes("累计概览"), "range title for default all");
  assert.ok(allTexts.includes("每月 Token 趋势图"), "trend title for all");
  assert.ok(allTexts.includes("模型用量"));
  assert.ok(allTexts.includes("claude-sonnet-4-5"), "model legend label");
  assert.ok(!allTexts.includes("其他模型"), "only 2 models, no other");
  const actionsTree = ctx._page.renderActions(view);
  const actionTexts = texts(actionsTree);
  assert.ok(actionTexts.includes("刷新"), "header action has refresh button");
  assert.ok(actionTexts.includes("本机用量"), "header shows the local-usage badge");
  assert.ok(
    find(actionsTree, function (n) { return n.t === "badge" && n.p && n.p.key === "local-badge"; }),
    "local-usage badge uses the host badge control"
  );
  assert.ok(
    actionTexts.some(function (t) { return /^更新于 \d\d:\d\d$/.test(t); }),
    "header action has updated time: " + actionTexts.join(" | ")
  );
  assert.ok(
    find(actionsTree, function (n) { return n.t === "button" && n.p && n.p.key === "refresh"; }),
    "refresh button lives in header actions, not the page body"
  );
  assert.deepStrictEqual(actionsTree.p.offset, { x: 0, y: 16 }, "header actions sit a bit lower than the title line");
  assert.ok(!allTexts.includes("刷新"), "page body no longer contains the refresh button");
  const rangeNote = find(tree, function (n) { return n.t === "text" && n.p && n.p.key === "range-note"; });
  assert.ok(
    rangeNote && String(rangeNote.content).startsWith("统计范围 ") && rangeNote.p.truncate === true && rangeNote.p.noWrap === true,
    "range note stays in the footer and truncates"
  );

  let cells = 0;
  let donutCanvas = null;
  let trendCanvas = null;
  let gridCanvas = null;
  let tooltips = 0;
  walk(tree, function (n) {
    if (n.t === "box" && n.p && n.p.h === 11 && n.p.w === "full" && n.p.radius === 3) cells++;
    if (n.t === "canvas" && n.p && n.p.key === "donut-canvas") donutCanvas = n;
    if (n.t === "canvas" && n.p && n.p.key === "trend-canvas") trendCanvas = n;
    if (n.t === "canvas" && n.p && n.p.key === "trend-grid-canvas") gridCanvas = n;
    if (n.t === "tooltip") tooltips++;
  });
  assert.strictEqual(cells, 364, "heat cells " + cells);
  assert.ok(donutCanvas && donutCanvas.p.shapes.length === 2, "donut arcs " + (donutCanvas && donutCanvas.p.shapes.length));
  assert.ok(donutCanvas.p.shapes.every(function (s) { return s.join === "round"; }), "donut arcs use joined stroke");
  assert.ok(trendCanvas && trendCanvas.p.shapes.length === 2 && trendCanvas.p.shapes.every(function (s) { return s.kind === "path"; }), "trend canvas holds only curve paths");
  assert.ok(trendCanvas.p.pin && trendCanvas.p.pin.left === 0, "trend canvas pinned");
  assert.ok(gridCanvas && gridCanvas.p.shapes.length === 4 && gridCanvas.p.shapes.every(function (s) { return s.kind === "line"; }), "trend grid canvas");
  assert.strictEqual(tooltips, 1, "only the donut rich tooltip: " + tooltips);
  let centerNode = null;
  let donutBox = null;
  let chartNode = null;
  walk(tree, function (n) {
    if (n.t === "col" && n.p && n.p.key === "donut-center") centerNode = n;
    if (n.t === "box" && n.p && n.p.key === "donut") donutBox = n;
    if (n.t === "box" && n.p && n.p.key === "chart") chartNode = n;
  });
  assert.ok(chartNode && chartNode.p.w === "full" && chartNode.p.h === 200, "trend chart keeps explicit full width + height");
  assert.ok(typeof chartNode.p.onHover === "function", "trend chart box clears hover on leave");
  assert.ok(typeof trendCanvas.p.onPointerMove === "function", "trend canvas owns hover move");
  assert.ok(!find(tree, function (n) { return n.p && n.p.key === "trend-tip"; }), "no trend tip before hover");
  assert.ok(centerNode && centerNode.p.pin && centerNode.p.pin.left === 68 && centerNode.p.pin.top === 68, "donut center pinned inside the hole");
  assert.ok(donutBox && donutBox.c.length === 2 && donutBox.c[1] === centerNode, "donut box keeps canvas + pinned center");

  const topBefore = find(tree, function (n) { return n.t === "col" && n.p && n.p.key === "usage-top"; });
  const listBefore = find(tree, function (n) { return n.t === "col" && n.p && n.p.key === "list"; });
  const legendBefore = find(tree, function (n) { return n.t === "row" && n.p && n.p.key === "legend"; });
  assert.ok(topBefore && listBefore && legendBefore, "memoized subtrees present");

  // animation: renderPage scheduled startAnim via task.delay; run it, then watch progress
  await flush();
  await new Promise(function (r) { setTimeout(r, 180); });
  const buildsBefore = memoBuilds;
  tree = ctx._page.render(view);
  assert.strictEqual(
    memoBuilds - buildsBefore,
    1,
    "only top-level usage-page rebuilt per animation frame, got " + (memoBuilds - buildsBefore)
  );
  const topMid = find(tree, function (n) { return n.t === "col" && n.p && n.p.key === "usage-top"; });
  const listMid = find(tree, function (n) { return n.t === "col" && n.p && n.p.key === "list"; });
  const legendMid = find(tree, function (n) { return n.t === "row" && n.p && n.p.key === "legend"; });
  assert.strictEqual(topMid, topBefore, "usage-top memo reused during animation");
  assert.strictEqual(listMid, listBefore, "models-list memo reused during animation");
  assert.strictEqual(legendMid, legendBefore, "trend-legend memo reused during animation");
  let midCanvas = null;
  walk(tree, function (n) {
    if (n.t === "canvas" && n.p.key === "trend-canvas") midCanvas = n;
  });
  const midD = midCanvas.p.shapes.filter(function (s) { return s.kind === "path"; })[0].d;
  await new Promise(function (r) { setTimeout(r, 1200); });
  tree = ctx._page.render(view);
  let fullCanvas = null;
  walk(tree, function (n) {
    if (n.t === "canvas" && n.p.key === "trend-canvas") fullCanvas = n;
  });
  const fullD = fullCanvas.p.shapes.filter(function (s) { return s.kind === "path"; })[0].d;
  assert.ok(fullD.length >= midD.length, "curve grows: " + midD.length + " -> " + fullD.length);
  assert.ok(fullD.includes("700.00"), "full path reaches last x: " + fullD.slice(-40));

  // 2b) trend hover: canvas pointer move selects the nearest point, draws dots and opens one tooltip
  let liveTrend = null;
  walk(tree, function (n) {
    if (n.t === "canvas" && n.p.key === "trend-canvas") liveTrend = n;
  });
  assert.strictEqual(typeof liveTrend.p.onPointerMove, "function", "trend canvas has onPointerMove");
  liveTrend.p.onPointerMove({ nx: 700 / 720, x: 700, y: 20, width: 720, height: 200 }); // rightmost point
  tree = ctx._page.render(view);
  let hoveredTrend = null;
  let openTrendTip = null;
  walk(tree, function (n) {
    if (n.t === "canvas" && n.p.key === "trend-canvas") hoveredTrend = n;
    if (n.t === "col" && n.p && n.p.key === "trend-tip") openTrendTip = n;
  });
  const dots = hoveredTrend.p.shapes.filter(function (s) { return s.kind === "circle"; });
  assert.strictEqual(dots.length, 2, "trend hover dots for 2 models, got " + dots.length);
  assert.ok(
    dots.every(function (d) { return d.stroke === "surface-1" && d.radius === 4 && d.center[0] === 700; }),
    "trend hover dot style and position"
  );
  assert.ok(
    openTrendTip && openTrendTip.p.pin && typeof openTrendTip.p.pin.left === "number" && typeof openTrendTip.p.pin.top === "number",
    "trend tip overlay renders at pointer"
  );
  assert.strictEqual(openTrendTip.p.shadow, "floating", "trend tip styled as floating card");
  const nameNode = find(openTrendTip, function (n) { return n.t === "text" && n.content === "claude-sonnet-4-5"; });
  assert.ok(
    nameNode && nameNode.p.truncate === true && nameNode.p.grow === 1 && nameNode.p.minW === 0,
    "model name truncates inside the card"
  );
  assert.ok(
    texts(openTrendTip).some(function (t) { return String(t).includes("claude-sonnet-4-5"); }),
    "trend tip lists hovered models"
  );
  // moving the pointer moves the card and flips it left/above when near edges
  liveTrend.p.onPointerMove({ nx: 700 / 720, x: 500, y: 100, width: 600, height: 200 });
  tree = ctx._page.render(view);
  let movedTip = null;
  walk(tree, function (n) {
    if (n.t === "col" && n.p && n.p.key === "trend-tip") movedTip = n;
  });
  assert.ok(movedTip, "trend tip stays open after pointer move");
  assert.strictEqual(movedTip.p.pin.left, 246, "trend tip flips to the left of the pointer near right edge");
  assert.strictEqual(movedTip.p.pin.top, 8, "trend tip sits above the pointer");
  let liveChart = null;
  walk(tree, function (n) {
    if (n.t === "box" && n.p && n.p.key === "chart") liveChart = n;
  });
  liveChart.p.onHover({ entered: false });
  tree = ctx._page.render(view);
  let clearedTrend = null;
  walk(tree, function (n) {
    if (n.t === "canvas" && n.p.key === "trend-canvas") clearedTrend = n;
  });
  assert.strictEqual(clearedTrend.p.shapes.filter(function (s) { return s.kind === "circle"; }).length, 0, "trend hover dots cleared");
  assert.ok(!find(tree, function (n) { return n.p && n.p.key === "trend-tip"; }), "trend tip cleared on leave");

  // 2c) donut hover: sector hit test opens tooltip and lightens that arc
  let liveDonut = null;
  walk(tree, function (n) {
    if (n.t === "canvas" && n.p.key === "donut-canvas") liveDonut = n;
  });
  assert.ok(liveDonut && typeof liveDonut.p.onPointerMove === "function", "donut canvas has onPointerMove");
  liveDonut.p.onPointerMove({ nx: 0.8549, ny: 0.5 }); // 3 o'clock, mid-ring -> first (claude) sector
  tree = ctx._page.render(view);
  let donutTip = null;
  let litDonut = null;
  walk(tree, function (n) {
    if (n.t === "tooltip" && n.p && n.p.key === "donut-tip") donutTip = n;
    if (n.t === "canvas" && n.p.key === "donut-canvas") litDonut = n;
  });
  assert.ok(donutTip && donutTip.p.open === true, "donut tooltip open on hover");
  assert.ok(texts(donutTip).includes("claude-sonnet-4-5"), "donut tooltip names hovered model");
  assert.ok(
    donutTip.c[1] && JSON.stringify(donutTip.c[1]).includes("1,580"),
    "donut tooltip shows model tokens"
  );
  const hoverHex = fmtLocal.lightenHex(fmtLocal.chartColors(false)[0], 0.16);
  assert.strictEqual(litDonut.p.shapes[0].stroke.hex, hoverHex, "hovered arc uses lightened color " + litDonut.p.shapes[0].stroke.hex);
  liveDonut.p.onHover({ entered: false });
  tree = ctx._page.render(view);
  let resetDonut = null;
  let resetTip = null;
  walk(tree, function (n) {
    if (n.t === "canvas" && n.p.key === "donut-canvas") resetDonut = n;
    if (n.t === "tooltip" && n.p && n.p.key === "donut-tip") resetTip = n;
  });
  assert.ok(resetTip && resetTip.p.disabled === true && !resetTip.p.open, "donut tooltip resets on leave");
  assert.strictEqual(resetDonut.p.shapes[0].stroke.hex, "#0b7fff", "arc color resets on leave");

  // 2d) today range: stats query starts at local midnight, trend is a single-point chart, only today's tokens count
  clickLabel(tree, "今日");
  await flush();
  assert.deepStrictEqual(storeData.prefs, { range: "today", heatMode: "daily" }, "today selection is saved to host Store");
  const todayFrom = "from=" + Math.floor(fmtLocal.startOfDay(Date.now()));
  assert.ok(
    server.statsPaths.some(function (p) { return p.indexOf(todayFrom) >= 0; }),
    "today stats request starts at local midnight: " + todayFrom + " in " + JSON.stringify(server.statsPaths.slice(-3))
  );
  tree = ctx._page.render(view);
  assert.ok(texts(tree).includes("今日概览"), "overview title today");
  assert.ok(texts(tree).includes("今日 Token 趋势图"), "today trend title");
  const todayCenter = find(tree, function (n) { return n.t === "col" && n.p && n.p.key === "donut-center"; });
  assert.ok(find(todayCenter, function (n) { return n.t === "text" && n.p && n.p.key === "v"; }).content === "1,345", "today donut totals only today's tokens");
  await flush();
  await new Promise(function (r) { setTimeout(r, 1100); });
  tree = ctx._page.render(view);
  let todayCanvas = null;
  let todayAxis = null;
  walk(tree, function (n) {
    if (n.t === "canvas" && n.p && n.p.key === "trend-canvas") todayCanvas = n;
    if (n.t === "row" && n.p && n.p.key === "axis") todayAxis = n;
  });
  assert.strictEqual(todayCanvas.p.shapes.filter(function (s) { return s.kind === "path"; }).length, 2, "today chart draws 24-hour lines per model");
  assert.ok(todayAxis && todayAxis.c.length > 4 && todayAxis.c[0].content === "0时", "today axis shows hour labels");
  const hour12X = 20 + (12 / 23) * 680;
  todayCanvas.p.onPointerMove({ nx: hour12X / 720, x: hour12X, y: 100, width: 720, height: 200 });
  tree = ctx._page.render(view);
  const todayTip = find(tree, function (n) { return n.t === "col" && n.p && n.p.key === "trend-tip"; });
  assert.ok(todayTip && texts(todayTip).some(function (t) { return String(t).indexOf("12:00") >= 0; }), "today hover tip shows the hour: " + JSON.stringify(texts(todayTip)));

  // 3) switch range to 7d
  clickLabel(tree, "近 7 日");
  await flush();
  assert.deepStrictEqual(storeData.prefs, { range: "7d", heatMode: "daily" }, "range selection is saved to host Store");
  tree = ctx._page.render(view);
  assert.ok(texts(tree).includes("近 7 日概览"), "overview title 7d");
  assert.ok(texts(tree).includes("每日 Token 趋势图"), "daily trend title");
  let tips = 0;
  walk(tree, function (n) {
    if (n.t === "tooltip") tips++;
  });
  assert.strictEqual(tips, 1, "7d tooltips (donut only) " + tips);
  await flush();
  await new Promise(function (r) { setTimeout(r, 1200); });
  tree = ctx._page.render(view);
  let t7 = null;
  walk(tree, function (n) {
    if (n.t === "canvas" && n.p.key === "trend-canvas") t7 = n;
  });
  assert.strictEqual(t7.p.shapes.filter(function (s) { return s.kind === "path"; }).length, 2, "7d paths after anim");

  // 4) heat mode switching
  clickLabel(tree, "每周");
  assert.deepStrictEqual(storeData.prefs, { range: "7d", heatMode: "weekly" }, "heat mode selection is saved to host Store");
  tree = ctx._page.render(view);
  let helped = 0;
  walk(tree, function (n) {
    if (n.t === "box" && n.p && n.p.help && n.p.h === 11) helped++;
  });
  assert.ok(helped >= 7 * 40, "weekly help cells " + helped);
  let weekCol = null;
  walk(tree, function (n) {
    if (n.t === "col" && n.p && n.p.key === "w51" && typeof n.p.onHover === "function") weekCol = n;
  });
  assert.ok(weekCol, "weekly column has onHover");
  weekCol.p.onHover({ entered: true });
  tree = ctx._page.render(view);
  let strong = 0;
  walk(tree, function (n) {
    if (n.t === "box" && n.p && n.p.h === 11 && n.p.border === "border-strong") strong++;
  });
  assert.ok(strong > 0, "hovered weekly column highlights cells, got " + strong);
  weekCol.p.onHover({ entered: false });
  tree = ctx._page.render(view);
  strong = 0;
  walk(tree, function (n) {
    if (n.t === "box" && n.p && n.p.h === 11 && n.p.border === "border-strong") strong++;
  });
  assert.strictEqual(strong, 0, "weekly column highlight cleared");
  clickLabel(tree, "累计");
  tree = ctx._page.render(view);
  helped = 0;
  walk(tree, function (n) {
    if (n.t === "box" && n.p && n.p.h === 11 && n.p.help) helped++;
  });
  assert.ok(helped >= 7 * 40, "cumulative help cells " + helped);
  clickLabel(tree, "每日");
  tree = ctx._page.render(view);
  let hoverCells = 0;
  walk(tree, function (n) {
    if (n.t === "box" && n.p && n.p.h === 11 && n.p.hover && n.p.hoverTransition === 0.12) hoverCells++;
  });
  assert.ok(hoverCells > 350, "daily cells get hover highlight: " + hoverCells);

  // 5) header refresh button: spinning icon while busy, normal icon when idle; manual refresh rescans fully
  let actionsNow = ctx._page.renderActions(view);
  const msgCallsBeforeRefresh = server.messageCalls;
  clickLabel(actionsNow, "刷新");
  tree = ctx._page.render(view);
  actionsNow = ctx._page.renderActions(view);
  const spinBtn = find(actionsNow, function (n) { return n.t === "button" && n.p && n.p.key === "refresh"; });
  assert.ok(spinBtn && spinBtn.p.icon === "usage-stats:refresh-spin", "refresh icon spins while busy");
  assert.ok(texts(actionsNow).includes("更新中…"), "header action shows updating while busy");
  const heatHead = find(tree, function (n) { return n.t === "row" && n.p && n.p.key === "head"; });
  const updating = find(heatHead, function (n) { return n.t === "text" && n.p && n.p.key === "heat-updating"; });
  assert.ok(updating && updating.content === "正在更新热力图…", "updating label shows in heat card header");
  await flush();
  assert.ok(server.messageCalls > msgCallsBeforeRefresh, "manual refresh performs a full heat scan");
  tree = ctx._page.render(view);
  actionsNow = ctx._page.renderActions(view);
  const idleBtn = find(actionsNow, function (n) { return n.t === "button" && n.p && n.p.key === "refresh"; });
  assert.ok(idleBtn && idleBtn.p.icon === "refresh", "refresh icon idle after load");
  assert.ok(!find(tree, function (n) { return n.p && n.p.key === "heat-updating"; }), "updating label cleared after load");
  assert.ok(texts(tree).includes("累计 Token"));

  // 5b) opening the usage settings page via route change refreshes stats and incrementally checks the heat cache
  const callsBeforeOpen = server.statsCalls;
  const msgCallsBeforeOpen = server.messageCalls;
  const listCallsBeforeOpen = server.sessionCalls;
  const cacheAfterLoad = storeData.heatCache;
  assert.ok(cacheAfterLoad && cacheAfterLoad.v === 1 && cacheAfterLoad.perSession && cacheAfterLoad.perSession.s1, "heat scan result cached");
  appService._routeCb({ kind: "settings", settingsPage: "general" });
  appService._routeCb({ kind: "settings", settingsPage: "usage-stats.usage" });
  await flush();
  assert.ok(server.statsCalls > callsBeforeOpen, "opening usage page refreshes data");
  assert.ok(server.sessionCalls > listCallsBeforeOpen, "incremental open lists sessions");
  assert.strictEqual(server.messageCalls, msgCallsBeforeOpen, "incremental open skips unchanged sessions' messages");
  const callsAfterOpen = server.statsCalls;
  tree = ctx._page.render(view);
  assert.strictEqual(server.statsCalls, callsAfterOpen, "re-render while open does not refresh again");
  // opening the page replays the transition animation from progress 0
  await flush();
  tree = ctx._page.render(view);
  let restartCanvas = null;
  walk(tree, function (n) {
    if (n.t === "canvas" && n.p.key === "trend-canvas") restartCanvas = n;
  });
  const restartPath = restartCanvas.p.shapes.filter(function (s) { return s.kind === "path"; })[0];
  assert.ok(
    !restartPath || (restartPath.d.length < fullD.length && !restartPath.d.includes("700.00")),
    "trend animation restarts from a partial curve on page open"
  );
  await new Promise(function (r) { setTimeout(r, 1200); });
  tree = ctx._page.render(view);
  restartCanvas = null;
  walk(tree, function (n) {
    if (n.t === "canvas" && n.p.key === "trend-canvas") restartCanvas = n;
  });
  assert.strictEqual(restartCanvas.p.shapes.length, 2, "trend animation finishes after reopen");
  appService._routeCb({ kind: "home" });
  appService._routeCb({ kind: "settings", settingsPage: "usage" });
  await flush();
  assert.ok(server.statsCalls > callsAfterOpen, "reopening usage page refreshes again");
  await flush();
  await new Promise(function (r) { setTimeout(r, 1200); });
  tree = ctx._page.render(view);

  // 6) sidebar slot
  const slotTree = ctx._slot.render();
  assert.ok(slotTree, "slot tree");
  assert.ok(texts(slotTree).includes("用量统计"));
  const entry = find(slotTree, function (n) { return n.t === "row" && n.p && n.p.label === "用量统计"; });
  assert.ok(entry && typeof entry.p.onPress === "function");
  entry.p.onPress();
  assert.strictEqual(ctx._opened, "usage");

  // 7) dark mode + reduced motion
  const treeDark = ctx._page.render({ dark: true, reducedMotion: false, Memo: view.Memo });
  assert.ok(texts(treeDark).includes("Token 活动"));
  const treeRM = ctx._page.render({ dark: false, reducedMotion: true, Memo: view.Memo });
  assert.ok(texts(treeRM).includes("Token 活动"));

  // 8) error paths: stats + heat fail, old data kept, retry recovers
  server.failStats = true;
  server.failHeat = true;
  clickLabel(ctx._page.renderActions(view), "刷新");
  await flush();
  let errTree = ctx._page.render(view);
  let errTexts = texts(errTree);
  assert.ok(
    errTexts.some(function (t) { return String(t).includes("加载失败：boom"); }),
    "stats error banner: " + JSON.stringify(errTexts.filter(function (t) { return String(t).includes("失败"); }))
  );
  assert.ok(
    errTexts.some(function (t) { return String(t).includes("热力图刷新失败：boom"); }),
    "heat error banner"
  );
  assert.ok(errTexts.includes("Token 活动"), "old heat data kept while heat refresh failed");
  server.failStats = false;
  server.failHeat = false;
  const retryBtn = find(errTree, function (n) { return n.t === "button" && n.p && n.p.text === "重试"; });
  assert.ok(retryBtn, "retry button");
  retryBtn.p.onPress();
  await flush();
  errTree = ctx._page.render(view);
  const errTexts2 = texts(errTree);
  assert.ok(!errTexts2.some(function (t) { return String(t).includes("失败："); }), "errors cleared after retry");

  // 9) narrow layout (host Layout.Narrow())
  ctx._narrow = true;
  tree = ctx._page.render(view);
  const narrowSummary = find(tree, function (n) { return n.p && n.p.key === "summary"; });
  assert.strictEqual(narrowSummary.t, "col", "narrow summary stacks vertically");
  const narrowOverview = find(tree, function (n) { return n.p && n.p.key === "overview"; });
  const narrowStats = find(narrowOverview, function (n) { return n.p && n.p.key === "stats"; });
  assert.strictEqual(narrowStats.t, "col", "narrow overview stats are a 2-row column");
  assert.strictEqual(narrowStats.c.length, 2, "narrow overview has two rows");
  assert.ok(narrowStats.c.every(function (r) { return r.t === "row" && r.c.length === 5; }), "each narrow overview row has 3 stats + 2 seps");
  const narrowMonths = find(tree, function (n) { return n.p && n.p.key === "heat-months"; });
  assert.ok(narrowMonths.c.every(function (t) { return t.p.size === 10; }), "narrow heat months use 10pt");
  const narrowUsage = find(tree, function (n) { return n.p && n.p.key === "usage"; });
  assert.ok(!narrowUsage || narrowUsage.p.gap === 14, "narrow model usage gap");
  ctx._narrow = false;

  // 10) preferences survive a fresh plugin setup (reload / next launch)
  clickLabel(tree, "每周");
  tree = ctx._page.render(view);
  setupFn(ctx);
  memoCache.clear(); // a reloaded plugin runtime starts with an empty host render cache
  const msgCallsBeforeRestart = server.messageCalls;
  tree = ctx._page.render(view);
  assert.ok(texts(tree).includes("近 7 日概览"), "restores saved range before data loads");
  assert.ok(texts(tree).includes("claude-sonnet-4-5"), "cached heat renders models before any network scan");
  assert.ok(storeData.heatCache && storeData.heatCache.v === 1 && storeData.heatCache.days, "heat cache persisted in host Store");
  await flush();
  assert.strictEqual(server.messageCalls, msgCallsBeforeRestart, "warm cache skips message requests when nothing changed");
  tree = ctx._page.render(view);
  assert.ok(texts(tree).includes("近 7 日概览"), "restores saved range after restart");
  let restoredWeekly = 0;
  walk(tree, function (n) {
    if (n.t === "box" && n.p && n.p.h === 11 && n.p.help) restoredWeekly++;
  });
  assert.ok(restoredWeekly >= 7 * 40, "restores saved heat mode after restart: " + restoredWeekly);

  if (contractCheck) {
    const rep = contractCheck.report();
    console.log("contract check: problems=" + rep.problems.length + " warnings=" + rep.warningCount); if (rep.warnings.length) console.log("warn sample: " + rep.warnings.join(", "));
    if (rep.problems.length) {
      console.log(rep.problems.slice(0, 40).join("\n"));
      process.exit(1);
    }
  }

  ctx._dispose();
  console.log("init.js mock-host self-check OK");
  process.exit(0);
})().catch(function (e) {
  console.error(e);
  process.exit(1);
});
