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
  RequestAsync: async function (method, p) {
    if (server.failStats && p.startsWith("/api/experimental/session/stats")) {
      return { ok: false, status: 500, error: "boom" };
    }
    if (server.failHeat && p.startsWith("/api/session")) {
      return { ok: false, status: 500, error: "boom" };
    }
    if (p.startsWith("/api/experimental/session/stats")) {
      const isAll = !/from=/.test(p);
      return { ok: true, json: { data: statsPayload(isAll ? "all" : "7d") } };
    }
    if (p.startsWith("/api/session?")) return { ok: true, json: { data: sessions, cursor: null } };
    const m = p.match(/^\/api\/session\/([^/]+)\/message\?type=([a-z]+)/);
    if (m) {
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
const ctx = {
  GetService: function (name) {
    if (name === "Server") return server;
    if (name === "Layout") return { OpenSettings: function (id) { ctx._opened = id; } };
    if (name === "System") return { UtcOffset: function () { return 28800; } };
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
  assert.ok(allTexts.includes("Token 活动"));
  assert.ok(allTexts.includes("时间范围"));
  assert.ok(allTexts.includes("近 7 日") && allTexts.includes("全部"));
  assert.ok(allTexts.includes("累计概览"), "range title for default all");
  assert.ok(allTexts.includes("每月 Token 趋势图"), "trend title for all");
  assert.ok(allTexts.includes("模型用量"));
  assert.ok(allTexts.includes("刷新"));
  assert.ok(
    allTexts.some(function (t) { return /^更新于 \d\d:\d\d$/.test(t); }),
    "updated text: " + allTexts.find(function (t) { return String(t).startsWith("更新于"); })
  );
  assert.ok(allTexts.includes("claude-sonnet-4-5"), "model legend label");
  assert.ok(!allTexts.includes("其他模型"), "only 2 models, no other");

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
  assert.strictEqual(tooltips, 12, "monthly tooltips " + tooltips);
  let hitsNode = null;
  let centerNode = null;
  let donutBox = null;
  walk(tree, function (n) {
    if (n.t === "row" && n.p && n.p.key === "trend-hits") hitsNode = n;
    if (n.t === "col" && n.p && n.p.key === "donut-center") centerNode = n;
    if (n.t === "box" && n.p && n.p.key === "donut") donutBox = n;
  });
  assert.ok(hitsNode && hitsNode.p.pin && hitsNode.p.pin.left === 0 && hitsNode.p.pin.bottom === 0, "trend hits pinned overlay");
  assert.ok(centerNode && centerNode.p.pin && centerNode.p.pin.left === 0 && centerNode.p.pin.top === 0, "donut center pinned overlay");
  assert.ok(donutBox && donutBox.c.length === 2 && donutBox.c[1] === centerNode, "donut box keeps canvas + pinned center");

  const topBefore = find(tree, function (n) { return n.t === "col" && n.p && n.p.key === "usage-top"; });
  const hitsBefore = find(tree, function (n) { return n.t === "row" && n.p && n.p.key === "trend-hits"; });
  const listBefore = find(tree, function (n) { return n.t === "col" && n.p && n.p.key === "list"; });
  const legendBefore = find(tree, function (n) { return n.t === "row" && n.p && n.p.key === "legend"; });
  assert.ok(topBefore && hitsBefore && listBefore && legendBefore, "memoized subtrees present");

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
  const hitsMid = find(tree, function (n) { return n.t === "row" && n.p && n.p.key === "trend-hits"; });
  const listMid = find(tree, function (n) { return n.t === "col" && n.p && n.p.key === "list"; });
  const legendMid = find(tree, function (n) { return n.t === "row" && n.p && n.p.key === "legend"; });
  assert.strictEqual(topMid, topBefore, "usage-top memo reused during animation");
  assert.strictEqual(hitsMid, hitsBefore, "trend-hits memo reused during animation");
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

  // 3) switch range to 7d
  clickLabel(tree, "近 7 日");
  await flush();
  tree = ctx._page.render(view);
  assert.ok(texts(tree).includes("近 7 日概览"), "overview title 7d");
  assert.ok(texts(tree).includes("每日 Token 趋势图"), "daily trend title");
  let tips = 0;
  walk(tree, function (n) {
    if (n.t === "tooltip") tips++;
  });
  assert.strictEqual(tips, 7, "7d tooltips " + tips);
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
  tree = ctx._page.render(view);
  let helped = 0;
  walk(tree, function (n) {
    if (n.t === "box" && n.p && n.p.help && n.p.h === 11) helped++;
  });
  assert.ok(helped >= 7 * 40, "weekly help cells " + helped);
  clickLabel(tree, "累计");
  tree = ctx._page.render(view);
  helped = 0;
  walk(tree, function (n) {
    if (n.t === "box" && n.p && n.p.h === 11 && n.p.help) helped++;
  });
  assert.ok(helped >= 7 * 40, "cumulative help cells " + helped);
  clickLabel(tree, "每日");
  tree = ctx._page.render(view);

  // 5) refresh button
  clickLabel(tree, "刷新");
  await flush();
  tree = ctx._page.render(view);
  assert.ok(texts(tree).includes("累计 Token"));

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
  clickLabel(treeRM, "刷新");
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
