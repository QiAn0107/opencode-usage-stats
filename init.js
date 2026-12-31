"use strict";

// 用量统计：ZCode 风格的用量设置页。
// 结构：摘要条 → Token 活动热力图（每日/每周/累计）→ 时间范围 → 范围概览 → 模型趋势折线 → 模型用量环形图 → 刷新。
// 数据来自当前窗口连接的 OpenCode server（通常是本机）。

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const data = require("./data.js");
const fmt = require("./format.js");

const STALE_MS = 60000;
const ANIM_MS = 1000;
const ANIM_STEP_MS = 16;
const TOP_MODELS = 6;
const ICON = "usage-stats:stats";

const RANGES = [
  { id: "today", label: "今日" },
  { id: "7d", label: "近 7 日" },
  { id: "30d", label: "近 30 日" },
  { id: "all", label: "全部" },
];

const HEAT_MODES = [
  { id: "daily", label: "每日" },
  { id: "weekly", label: "每周" },
  { id: "cumulative", label: "累计" },
];

const SMALL = Object.freeze({ size: 12, color: "text-weaker" });
const CARD = Object.freeze({ w: "full", px: 18, py: 16, fill: "surface-1", radius: 12 });

// 环形图：外半径 96、内半径 63、描边 33（与原型一致）；每段之间约 2px 缝隙。
const DONUT_R = 79.5;
const DONUT_W = 33;
const DONUT_GAP = 0.0126;

function errorText(e) {
  return e && e.message ? e.message : String(e || "未知错误");
}

module.exports = plugin.defineWindow(function (ctx) {
  const Server = ctx.GetService("Server");
  const Layout = ctx.GetService("Layout");
  let App = null;
  try {
    App = ctx.GetService("App");
  } catch (e) {}
  // 宿主 JS 引擎的 Date 按 UTC 运行；用 System.UtcOffset 把时间戳换算成本地时间再显示/按日分桶。
  try {
    const System = ctx.GetService("System");
    if (System && typeof System.UtcOffset === "function") {
      fmt.setUtcOffsetProvider(function (ms) {
        return System.UtcOffset(ms);
      });
    }
  } catch (e) {}
  const changed = ctx.CreateSignal();

  // 宿主 Store：记住上次选择的时间范围与热力图模式，以及上次扫描结果（用于增量刷新和秒开）。
  // 没有 Store 服务时退回默认值，每次打开做全量扫描。
  let Store = null;
  try {
    Store = ctx.GetService("Store");
  } catch (e) {}
  let prefsStore = null;
  let heatCacheStore = null;
  try {
    if (Store && typeof Store.Value === "function") {
      prefsStore = Store.Value("prefs", { range: "all", heatMode: "daily" });
      heatCacheStore = Store.Value("heatCache", null);
    }
  } catch (e) {}

  function readPrefs() {
    if (!prefsStore) return {};
    try {
      const v = prefsStore.Get();
      return v && typeof v === "object" ? v : {};
    } catch (e) {
      return {};
    }
  }

  function savePrefs() {
    if (!prefsStore) return;
    try {
      prefsStore.Set({ range: state.range, heatMode: state.heatMode });
    } catch (e) {}
  }

  function readHeatCache() {
    if (!heatCacheStore) return null;
    try {
      const v = heatCacheStore.Get();
      if (!data.isHeatCache(v)) return null;
      const today = fmt.dayKey(Date.now());
      if (v.hoursDay !== today) {
        // 缓存是昨天或更早的：今日小时桶清空（当日新消息会在增量刷新时补上），日聚合保留。
        const hours = [];
        for (let h = 0; h < 24; h++) hours.push({ tokens: 0, models: {} });
        return Object.assign({}, v, { hours: hours, hoursDay: today });
      }
      return v;
    } catch (e) {
      return null;
    }
  }

  function saveHeatCache(heat) {
    if (!heatCacheStore) return;
    try {
      heatCacheStore.Set(heat);
    } catch (e) {}
  }

  let disposed = false;
  let animTimer = null;
  ctx.Disposing.Connect(function () {
    disposed = true;
    if (animTimer) {
      clearTimeout(animTimer);
      animTimer = null;
    }
  });

  const savedPrefs = readPrefs();
  const cachedHeat = readHeatCache();
  const state = {
    range:
      savedPrefs.range === "today" ||
      savedPrefs.range === "7d" ||
      savedPrefs.range === "30d" ||
      savedPrefs.range === "all"
        ? savedPrefs.range
        : "all",
    heatMode:
      savedPrefs.heatMode === "daily" || savedPrefs.heatMode === "weekly" || savedPrefs.heatMode === "cumulative"
        ? savedPrefs.heatMode
        : "daily",
    stats: null,
    statsRange: "",
    statsError: "",
    statsLoading: false,
    statsAt: 0,
    statsSeq: 0,
    lifetime: null,
    lifetimeError: "",
    lifetimeLoading: false,
    lifetimeAt: 0,
    lifetimeSeq: 0,
    heat: cachedHeat,
    grid: cachedHeat ? fmt.buildActivityGrid(Date.now(), cachedHeat.days) : null,
    heatError: "",
    heatLoading: false,
    heatAt: cachedHeat && cachedHeat.savedAt ? cachedHeat.savedAt : 0,
    heatSeq: 0,
    anim: 1,
    animPending: true,
    animStart: 0,
    reducedMotion: false,
    hoverModel: "",
    trendHover: -1,
    trendPointerX: -1,
    trendPointerY: -1,
    trendChartW: 720,
    heatHover: -1,
  };

  // ---------- palettes（主题切换时缓存 ui.hex 对象） ----------
  const paletteCache = { light: null, dark: null };
  function palettes(dark) {
    const key = dark ? "dark" : "light";
    if (!paletteCache[key]) {
      paletteCache[key] = {
        chart: fmt.chartColors(dark).map(function (c) { return ui.hex(c); }),
        chartHover: fmt.chartColors(dark).map(function (c) { return ui.hex(fmt.lightenHex(c, 0.16)); }),
        heat: ["surface-2"].concat(fmt.heatColors(dark).map(function (c) { return ui.hex(c); })),
        heatHover: ["surface-3"].concat(fmt.heatColors(dark).map(function (c) { return ui.hex(fmt.lightenHex(c, 0.16)); })),
      };
    }
    return paletteCache[key];
  }

  function fire() {
    if (!disposed) changed.Fire();
  }

  // 宿主窗口 < 768px 时切到窄屏布局（与原型 @media 720px 的堆叠方式一致）；Layout.Narrow 是响应式依赖。
  function isNarrow() {
    try {
      return !!(Layout && typeof Layout.Narrow === "function" && Layout.Narrow());
    } catch (e) {
      return false;
    }
  }

  // ---------- animation ----------
  function scheduleAnim() {
    if (disposed || animTimer) return;
    animTimer = setTimeout(animTick, ANIM_STEP_MS);
  }
  function animTick() {
    animTimer = null;
    if (disposed) return;
    const t = Math.min(1, (Date.now() - state.animStart) / ANIM_MS);
    state.anim = 1 - Math.pow(1 - t, 3);
    fire();
    if (t < 1) scheduleAnim();
  }
  function startAnim() {
    if (disposed) return;
    if (animTimer) {
      clearTimeout(animTimer);
      animTimer = null;
    }
    if (state.reducedMotion) {
      state.anim = 1;
      fire();
      return;
    }
    state.anim = 0;
    state.animStart = Date.now();
    fire();
    scheduleAnim();
  }

  // ---------- requests ----------
  function request(method, path) {
    return Server.RequestAsync(method, path);
  }

  function refreshStats(force) {
    if (disposed) return;
    if (state.statsLoading && !force) return;
    const seq = ++state.statsSeq;
    const range = state.range;
    state.statsLoading = true;
    state.statsError = "";
    fire();
    task.spawn(async function () {
      let stats = null;
      let failure = "";
      try {
        stats = await data.loadStats(request, range, Date.now());
      } catch (e) {
        failure = errorText(e);
      }
      if (disposed || seq !== state.statsSeq) return;
      if (stats) {
        state.stats = stats;
        state.statsRange = range;
        state.statsAt = Date.now();
        state.statsError = "";
        state.trendHover = -1;
        state.hoverModel = "";
        if (range === "all") {
          // "全部" 的汇总同时作为摘要条的 lifetime 数据
          state.lifetime = stats;
          state.lifetimeAt = Date.now();
          state.lifetimeError = "";
        }
      } else {
        state.statsError = failure || "加载失败";
      }
      state.statsLoading = false;
      fire();
    });
  }

  function refreshLifetime(force) {
    if (disposed) return;
    if (state.range === "all") return; // 当前 stats 即 all，会顺带写入 lifetime
    if (state.lifetimeLoading && !force) return;
    if (!force && state.lifetime && Date.now() - state.lifetimeAt <= STALE_MS) return;
    const seq = ++state.lifetimeSeq;
    state.lifetimeLoading = true;
    state.lifetimeError = "";
    task.spawn(async function () {
      let stats = null;
      let failure = "";
      try {
        stats = await data.loadStats(request, "all", Date.now());
      } catch (e) {
        failure = errorText(e);
      }
      if (disposed || seq !== state.lifetimeSeq) return;
      if (stats) {
        state.lifetime = stats;
        state.lifetimeAt = Date.now();
        state.lifetimeError = "";
      } else {
        state.lifetimeError = failure || "加载失败";
      }
      state.lifetimeLoading = false;
      fire();
    });
  }

  // mode: "full" 手动全量重扫；"incremental" 忽略新鲜度做一次增量刷新；否则只在缺失/超过 60s 时增量刷新。
  function refreshHeat(mode) {
    if (disposed) return;
    if (state.heatLoading) return;
    const full = mode === "full";
    const force = full || mode === "incremental";
    if (!force && state.heat && Date.now() - state.heatAt <= STALE_MS) return;
    const seq = ++state.heatSeq;
    state.heatLoading = true;
    state.heatError = "";
    fire();
    task.spawn(async function () {
      let heat = null;
      let failure = "";
      try {
        heat = await data.loadHeatmap(request, { now: Date.now(), cache: full ? null : state.heat });
      } catch (e) {
        failure = errorText(e);
      }
      if (disposed || seq !== state.heatSeq) return;
      if (heat) {
        state.heat = heat;
        state.heatAt = Date.now();
        state.heatError = "";
        state.grid = fmt.buildActivityGrid(Date.now(), heat.days);
        saveHeatCache(heat);
      } else {
        state.heatError = failure || "加载失败";
      }
      state.heatLoading = false;
      fire();
    });
  }

  // heatMode 为空时只有热力图缺失或过期才做增量刷新；"incremental" / "full" 由调用方强制指定。
  function ensureFresh(force, heatMode) {
    if (disposed) return;
    const now = Date.now();
    if (force || !state.stats || now - state.statsAt > STALE_MS) refreshStats(force);
    if (state.range !== "all" && (force || !state.lifetime || now - state.lifetimeAt > STALE_MS)) refreshLifetime(force);
    refreshHeat(heatMode);
  }

  let routeHooked = false;
  let usageOpen = false;

  function onRoute(route) {
    // 宿主 RouteInfo.settingsPage 对插件页通常是 "<pluginId>.<pageId>"（"usage-stats.usage"），也兼容裸 id。
    const page = route && route.kind === "settings" ? route.settingsPage : "";
    const open = page === "usage" || page === "usage-stats.usage";
    if (open) {
      if (!usageOpen) {
        usageOpen = true;
        state.animPending = true; // 每次打开页面都重播折线/环形过渡动画
        ensureFresh(true, "incremental");
      }
    } else {
      usageOpen = false;
    }
  }

  if (App && App.RouteChanged && typeof App.RouteChanged.Connect === "function") {
    routeHooked = true;
    App.RouteChanged.Connect(onRoute);
    try {
      if (typeof App.Route === "function") onRoute(App.Route());
    } catch (e) {}
  }

  function openUsage() {
    Layout.OpenSettings("usage");
    // 有 App.RouteChanged 时由路由事件强制刷新，避免重复请求
    if (!routeHooked) ensureFresh(false);
  }

  function setRange(next) {
    if (next !== "today" && next !== "7d" && next !== "30d" && next !== "all") return;
    if (state.range === next) return;
    state.range = next;
    state.trendHover = -1;
    state.hoverModel = "";
    state.animPending = true;
    savePrefs();
    refreshStats(true);
    if (next !== "all") refreshLifetime(false);
  }

  function setHeatMode(next) {
    if (next !== "daily" && next !== "weekly" && next !== "cumulative") return;
    if (state.heatMode === next) return;
    state.heatMode = next;
    state.heatHover = -1;
    savePrefs();
    fire();
  }

  function setHeatHover(index, entered) {
    if (entered) {
      if (state.heatHover === index) return;
      state.heatHover = index;
    } else {
      if (state.heatHover !== index) return;
      state.heatHover = -1;
    }
    fire();
  }

  function retryAll() {
    state.animPending = true;
    ensureFresh(true, "full");
  }

  function retryHeat() {
    refreshHeat("full");
  }

  Server.Connected.Connect(function () {
    ensureFresh(false);
  });

  // ---------- shared UI ----------
  function pillTabs(items, current, onPick, key) {
    return ui.row(
      { key: key, align: "center", gap: 0, pad: 2, radius: 999, fill: "surface-2", shrink: false },
      items.map(function (it) {
        const active = it.id === current;
        const box = {
          key: it.id,
          px: 10,
          py: 3,
          radius: 999,
          cursor: "pointer",
          focusable: true,
          role: "button",
          label: it.label,
          onPress: function () {
            onPick(it.id);
          },
        };
        if (active) {
          box.fill = "bg-base";
          box.border = "border-weak";
        } else {
          box.hover = "surface-hover";
        }
        return ui.box(
          box,
          [
            ui.text(it.label, {
              key: "t",
              size: 12,
              weight: active ? "semibold" : "medium",
              color: active ? "text-strong" : "text-weak",
              noWrap: true,
            }),
          ]
        );
      })
    );
  }

  function renderError(message, retry, key) {
    return ui.row(
      { key: key, w: "full", align: "center", gap: 10, pad: 12, radius: 12, fill: "status-danger-bg", wrap: true },
      [
        ui.text("加载失败：" + message, { key: "msg", size: 13, color: "status-danger", wrap: true, grow: 1 }),
        ui.button({ key: "retry", text: "重试", size: "small", variant: "outline", onPress: retry }),
      ]
    );
  }

  // ---------- summary strip（lifetime，固定不随范围变化） ----------
  function renderSummary(lifetime, narrow) {
    const grid = state.grid;
    const heat = state.heat;
    const items = [
      ["累计 Token", lifetime ? fmt.tokens(fmt.totalTokens(lifetime.tokens)) : "—"],
      ["峰值 Token", grid ? fmt.tokens(grid.maxDaily) : "—"],
      ["最长会话", heat && grid && heat.longestSessionMs > 0 ? fmt.durationText(heat.longestSessionMs) : "—"],
      ["当前连续", grid ? fmt.int(grid.currentStreak) + " 天" : "—"],
      ["最长连续", grid ? fmt.int(grid.longestStreak) + " 天" : "—"],
    ];
    const children = [];
    items.forEach(function (pair, i) {
      if (narrow) {
        if (i > 0) children.push(ui.box({ key: "sep" + i, w: "full", h: 1, fill: "border-weak" }));
        children.push(
          ui.col({ key: "s" + i, w: "full", center: true, gap: 2, py: 12, px: 16 }, [
            ui.text(pair[1], { key: "v", size: 20, weight: "semibold", tabular: true, color: "text-strong", noWrap: true }),
            ui.text(pair[0], { key: "l", size: 12, color: "text-weak", noWrap: true }),
          ])
        );
        return;
      }
      if (i > 0) children.push(ui.box({ key: "sep" + i, w: 1, h: 28, fill: "border-weak", shrink: false }));
      children.push(
        ui.col({ key: "s" + i, grow: 1, minW: 0, center: true, gap: 2, py: 10, px: 6 }, [
          ui.text(pair[1], { key: "v", size: 20, weight: "semibold", tabular: true, color: "text-strong", noWrap: true }),
          ui.text(pair[0], { key: "l", size: 12, color: "text-weak", noWrap: true }),
        ])
      );
    });
    const boxProps = { key: "summary", w: "full", py: 4, minH: 62, fill: "surface-1", radius: 12 };
    if (narrow) return ui.col(boxProps, children);
    boxProps.align = "center";
    return ui.row(boxProps, children);
  }

  // ---------- token activity heatmap ----------
  function renderHeatGrid(grid, mode, palette) {
    const cols = grid.weeks.map(function (week, w) {
      let colInfo = null;
      if (mode !== "daily") {
        const value = mode === "weekly" ? grid.weeklyTokens[w] : grid.cumTokens[w];
        const max = mode === "weekly" ? grid.maxWeekly : grid.maxCum;
        let last = week[6];
        for (let k = 6; k >= 0; k--) {
          if (!week[k].future) {
            last = week[k];
            break;
          }
        }
        const turns = mode === "weekly" ? grid.weeklyTurns[w] : grid.cumTurns[w];
        const help =
          mode === "weekly"
            ? fmt.monthDay(week[0].dateMs) + " - " + fmt.monthDay(last.dateMs) + " · " + fmt.tokens(value) + " tokens · " + fmt.int(turns) + " 轮消息"
            : "截至 " + fmt.fullDate(last.dateMs) + " · 累计 " + fmt.tokens(value) + " tokens · " + fmt.int(turns) + " 轮消息";
        colInfo = { level: fmt.heatLevel(value, max), fill: fmt.heatFill(value, max), help: help };
      }
      const cells = week.map(function (c, r) {
        let level = 0;
        let bordered = false;
        let help;
        if (mode === "daily") {
          level = fmt.heatLevel(c.tokens, grid.maxDaily);
          bordered = c.tokens > 0;
          help = c.future
            ? undefined
            : fmt.fullDate(c.dateMs) + " · " + fmt.tokens(c.tokens) + " tokens · " + fmt.int(c.turns) + " 轮消息";
        } else {
          const filled = colInfo.fill > 0 && r >= 7 - colInfo.fill;
          level = filled ? colInfo.level : 0;
          bordered = filled;
          help = colInfo.help;
        }
        const cell = {
          key: c.key,
          w: "full",
          h: 11,
          radius: 3,
          fill: palette.heat[level],
        };
        if (bordered) cell.border = mode !== "daily" && state.heatHover === w ? "border-strong" : "border-base";
        if (mode === "daily" && !c.future) {
          // 宿主不支持 hover 时 scale 放大，用背景提亮代替原型的 scale(1.14)。
          cell.hover = palette.heatHover[level];
          cell.hoverTransition = 0.12;
        }
        if (help !== undefined) cell.help = help;
        return ui.box(cell);
      });
      if (mode === "daily") return ui.col({ key: "w" + w, grow: 1, minW: 0, gap: 3 }, cells);
      return ui.col(
        {
          key: "w" + w,
          grow: 1,
          minW: 0,
          gap: 3,
          onHover: function (ev) {
            setHeatHover(w, !ev || ev.entered !== false);
          },
        },
        cells
      );
    });
    return ui.row({ key: "heat-grid", w: "full", gap: 2, mt: 14, align: "start" }, cols);
  }

  function renderHeatMonths(months, narrow) {
    return ui.row(
      { key: "heat-months", w: "full", gap: 2, mt: 10, align: "center" },
      months.map(function (m, i) {
        return ui.text(m.text, { key: "m" + i, grow: m.span, size: narrow ? 10 : 11, color: "text-weaker", noWrap: true });
      })
    );
  }

  function renderHeatCard(dark, narrow) {
    const palette = palettes(dark);
    const heat = state.heat;
    const grid = state.grid;
    const headLeft = [ui.text("Token 活动", { key: "title", size: 14, weight: "semibold", color: "text-strong", noWrap: true })];
    if (state.heatLoading && heat && grid && !state.heatError) {
      headLeft.push(ui.text("正在更新热力图…", SMALL, { key: "heat-updating", noWrap: true }));
    }
    const children = [
      ui.row({ key: "head", w: "full", align: "center", justify: "between", gap: 12, mb: 14 }, [
        ui.row({ key: "head-left", align: "center", gap: 10, minW: 0, grow: 1 }, headLeft),
        pillTabs(HEAT_MODES, state.heatMode, setHeatMode, "heat-modes"),
      ]),
    ];
    if (heat && grid) {
      children.push(renderHeatGrid(grid, state.heatMode, palette));
      children.push(renderHeatMonths(grid.months, narrow));
      if (heat.failed > 0) {
        children.push(
          ui.text("有 " + heat.failed + " 个会话读取失败，热力图可能不完整", {
            key: "heat-warn",
            size: 12,
            color: "status-warning",
            mt: 8,
          })
        );
      }
      if (state.heatError) {
        children.push(
          ui.row({ key: "heat-err", w: "full", align: "center", gap: 8, wrap: true, mt: 10 }, [
            ui.text("热力图刷新失败：" + state.heatError, { key: "msg", size: 12, color: "status-danger", wrap: true, grow: 1 }),
            ui.button({ key: "retry", text: "重试", size: "small", variant: "outline", onPress: retryHeat }),
          ])
        );
      }
    } else if (state.heatError) {
      children.push(
        ui.row({ key: "heat-err", w: "full", align: "center", gap: 8, wrap: true, py: 8 }, [
          ui.text("热力图加载失败：" + state.heatError, { key: "msg", size: 12, color: "status-danger", wrap: true, grow: 1 }),
          ui.button({ key: "retry", text: "重试", size: "small", variant: "outline", onPress: retryHeat }),
        ])
      );
    } else {
      children.push(
        ui.row({ key: "heat-loading", align: "center", gap: 8, py: 14 }, [
          ui.loader({ key: "spinner", size: 14 }),
          ui.text("正在按天统计最近一年的 Token…", SMALL, { key: "t" }),
        ])
      );
    }
    // 卡片从首帧起保持与最终内容接近的高度，避免数据到达后上方高度变化触发宿主滚动锚定。
    return ui.col(CARD, { key: "heat", gap: 0, minH: 208 }, children);
  }

  // ---------- range row + range overview ----------
  function renderRangeRow() {
    return ui.row({ key: "range-row", w: "full", align: "center", justify: "between", gap: 12, wrap: true }, [
      ui.text("时间范围", { key: "t", size: 14, weight: "semibold", color: "text-strong", noWrap: true }),
      pillTabs(RANGES, state.range, setRange, "ranges"),
    ]);
  }

  function rangeTitle(range) {
    if (range === "today") return "今日概览";
    if (range === "7d") return "近 7 日概览";
    if (range === "30d") return "近 30 日概览";
    return "累计概览";
  }

  function renderRangeOverview(stats, narrow) {
    const items = stats
      ? [
          ["Token", fmt.tokens(fmt.totalTokens(stats.tokens))],
          ["费用", fmt.money(stats.cost)],
          ["缓存命中率", fmt.percentValue(fmt.cacheHitRate(stats.tokens))],
          ["会话", fmt.int(stats.sessions)],
          ["请求", fmt.int(stats.prompts)],
          ["步数", fmt.int(stats.steps)],
        ]
      : [
          ["Token", "—"],
          ["费用", "—"],
          ["缓存命中率", "—"],
          ["会话", "—"],
          ["请求", "—"],
          ["步数", "—"],
        ];
    function statItem(pair, i, extra) {
      return ui.col(Object.assign({ key: "s" + i, grow: 1, minW: 0, center: true, gap: 2 }, extra), [
        ui.text(pair[1], { key: "v", size: 16, weight: "semibold", tabular: true, color: "text-strong", noWrap: true }),
        ui.text(pair[0], { key: "l", size: 12, color: "text-weak", noWrap: true }),
      ]);
    }
    const title = ui.text(rangeTitle(state.statsRange || state.range), {
      key: "title",
      size: 14,
      weight: "semibold",
      color: "text-strong",
      noWrap: true,
    });
    if (narrow) {
      // 窄屏 3 列 × 2 行，列间保留竖分隔线。
      const rows = [];
      for (let r = 0; r < 2; r++) {
        const rowChildren = [];
        for (let c = 0; c < 3; c++) {
          const i = r * 3 + c;
          if (c > 0) rowChildren.push(ui.box({ key: "sep" + i, w: 1, h: 28, fill: "border-weak", shrink: false }));
          rowChildren.push(statItem(items[i], i, { py: 6, px: 4 }));
        }
        rows.push(ui.row({ key: "r" + r, w: "full", align: "center" }, rowChildren));
      }
      return ui.col(CARD, { key: "overview", gap: 10 }, [title, ui.col({ key: "stats", w: "full", gap: 8 }, rows)]);
    }
    const children = [];
    items.forEach(function (pair, i) {
      if (i > 0) children.push(ui.box({ key: "sep" + i, w: 1, h: 28, fill: "border-weak", shrink: false }));
      children.push(statItem(pair, i, { py: 6, px: 4 }));
    });
    return ui.col(CARD, { key: "overview", gap: 10 }, [
      title,
      ui.row({ key: "stats", w: "full", align: "center" }, children),
    ]);
  }

  // ---------- animation data cache ----------
  // 趋势/模型聚合与曲线几何只依赖非动画状态；动画每帧复用，避免重复遍历每日数据与重复 toFixed。
  const dataCache = { sig: "", trend: null, ranked: null, lineModels: [], labels: {}, geo: null };

  function animData(baseSig) {
    if (dataCache.sig === baseSig) return dataCache;
    const ready = !!(state.heat && state.grid);
    const trend = ready ? fmt.buildTrend(state.range, Date.now(), state.heat.days, state.heat.hours) : null;
    const ranked = trend ? fmt.rankModels(trend.points, TOP_MODELS) : [];
    const lineModels = ranked.filter(function (m) { return !m.other; });
    const labels = fmt.modelLabels(lineModels.map(function (m) { return m.key; }));
    let geo = null;
    if (trend && lineModels.length > 0) {
      const pts = trend.points;
      const n = pts.length;
      const W = 720;
      const H = 200;
      const TOP = 8;
      const BOTTOM = 188;
      const xs = [];
      for (let i = 0; i < n; i++) xs.push(n <= 1 ? W / 2 : 20 + (i / (n - 1)) * (W - 40));
      let maxVal = 0;
      lineModels.forEach(function (m) {
        for (let i = 0; i < n; i++) {
          const v = pts[i].models[m.key] || 0;
          if (v > maxVal) maxVal = v;
        }
      });
      if (!(maxVal > 0)) maxVal = 1;
      const series = lineModels.map(function (m) {
        const raw = [];
        for (let i = 0; i < n; i++) {
          const v = pts[i].models[m.key] || 0;
          raw.push({ x: xs[i], y: TOP + (1 - v / maxVal) * (BOTTOM - TOP) });
        }
        // 预计算整条单调三次曲线：每段控制点、C 字符串与逐点前缀；动画每帧只重算截断处的一段。
        const controls = fmt.monotoneBezierControls(raw);
        const coords = raw.map(function (p) { return p.x.toFixed(2) + " " + p.y.toFixed(2); });
        const segs = [];
        const prefix = ["M" + coords[0]];
        for (let k = 0; k < raw.length - 1; k++) {
          const c = controls[k];
          const p2 = raw[k + 1];
          segs.push(
            " C" + c[0].toFixed(2) + " " + c[1].toFixed(2) + " " + c[2].toFixed(2) + " " + c[3].toFixed(2) +
              " " + p2.x.toFixed(2) + " " + p2.y.toFixed(2)
          );
          prefix.push(prefix[k] + segs[k]);
        }
        return { raw: raw, controls: controls, prefix: prefix, full: raw.length >= 2 ? prefix[raw.length - 1] : "" };
      });
      geo = { n: n, xs: xs, W: W, H: H, TOP: TOP, BOTTOM: BOTTOM, series: series };
    }
    dataCache.sig = baseSig;
    dataCache.trend = trend;
    dataCache.ranked = ranked;
    dataCache.lineModels = lineModels;
    dataCache.labels = labels;
    dataCache.geo = geo;
    return dataCache;
  }

  // 按 progress 截取预计算曲线：沿用单调三次的控制点，末段用 De Casteljau 取 [0, frac] 子曲线。
  function curvePath(curve, progress) {
    const raw = curve.raw;
    const n = raw.length;
    if (n < 2) return "";
    const p = Math.max(0, Math.min(1, progress));
    if (p <= 0) return "";
    if (p >= 1) return curve.full;
    const segs = n - 1;
    const exact = p * segs;
    const idx = Math.min(segs - 1, Math.floor(exact));
    const frac = exact - idx;
    if (frac <= 1e-6) return idx > 0 ? curve.prefix[idx] : "";
    const p0 = raw[idx];
    const p3 = raw[idx + 1];
    const c = curve.controls[idx];
    const q0x = p0.x + (c[0] - p0.x) * frac;
    const q0y = p0.y + (c[1] - p0.y) * frac;
    const q1x = c[0] + (c[2] - c[0]) * frac;
    const q1y = c[1] + (c[3] - c[1]) * frac;
    const q2x = c[2] + (p3.x - c[2]) * frac;
    const q2y = c[3] + (p3.y - c[3]) * frac;
    const r0x = q0x + (q1x - q0x) * frac;
    const r0y = q0y + (q1y - q0y) * frac;
    const r1x = q1x + (q2x - q1x) * frac;
    const r1y = q1y + (q2y - q1y) * frac;
    const sx = r0x + (r1x - r0x) * frac;
    const sy = r0y + (r1y - r0y) * frac;
    return (
      curve.prefix[idx] +
      " C" + q0x.toFixed(2) + " " + q0y.toFixed(2) +
      " " + r0x.toFixed(2) + " " + r0y.toFixed(2) +
      " " + sx.toFixed(2) + " " + sy.toFixed(2)
    );
  }

  // ---------- trend chart ----------
  function renderTrendChart(view, data, colors, baseSig) {
    const geo = data.geo;
    const pts = data.trend.points;
    const lineModels = data.lineModels;
    const labels = data.labels;
    const W = geo.W;
    const H = geo.H;
    const TOP = geo.TOP;
    const BOTTOM = geo.BOTTOM;

    const progress = state.reducedMotion ? 1 : Math.max(0, Math.min(1, state.anim));
    const n = geo.n;
    const shapes = [];
    lineModels.forEach(function (m, idx) {
      const d = curvePath(geo.series[idx], progress);
      if (d) {
        shapes.push({
          kind: "path",
          d: d,
          stroke: colors[idx],
          strokeWidth: 2,
          join: "round",
          cap: "round",
        });
      }
    });

    // 今日范围只有一个点，没有折线可画：直接画出各模型的点。
    if (n === 1 && progress >= 1) {
      lineModels.forEach(function (m, idx) {
        if ((pts[0].models[m.key] || 0) <= 0) return;
        const q = geo.series[idx].raw[0];
        if (!q) return;
        shapes.push({
          kind: "circle",
          center: [q.x, q.y],
          radius: 4,
          fill: colors[idx],
          stroke: "surface-1",
          strokeWidth: 2,
        });
      });
    }

    const hoverIdx = state.trendHover >= 0 && state.trendHover < n ? state.trendHover : -1;
    if (hoverIdx >= 0 && progress >= 1) {
      lineModels.forEach(function (m, idx) {
        if ((pts[hoverIdx].models[m.key] || 0) <= 0) return;
        const q = geo.series[idx].raw[hoverIdx];
        if (!q) return;
        shapes.push({
          kind: "circle",
          center: [q.x, q.y],
          radius: 4,
          fill: colors[idx],
          stroke: "surface-1",
          strokeWidth: 2,
        });
      });
    }

    // 静态网格虚线单独一层并 memo，每帧只有曲线 canvas 重建。
    const gridCanvas = view.Memo("trend-grid", baseSig, function () {
      const gridShapes = [];
      for (let g = 0; g < 4; g++) {
        const gy = TOP + ((BOTTOM - TOP) * g) / 3;
        gridShapes.push({ kind: "line", from: [0, gy], to: [W, gy], color: "border-weak", width: 1, dash: [3, 3] });
      }
      return ui.canvas({
        key: "trend-grid-canvas",
        pin: { left: 0, top: 0, right: 0, bottom: 0 },
        viewBox: [W, H],
        shapes: gridShapes,
        role: "img",
        label: "趋势图网格",
      });
    });
    const canvas = ui.canvas({
      key: "trend-canvas",
      pin: { left: 0, top: 0, right: 0, bottom: 0 },
      viewBox: [W, H],
      shapes: shapes,
      role: "img",
      label: data.trend.title + "，按模型展示",
      onPointerMove: function (ev) {
        if (!ev || n <= 0) return;
        const nx = typeof ev.nx === "number" ? ev.nx : typeof ev.x === "number" && ev.width > 0 ? ev.x / ev.width : null;
        if (nx === null) return;
        const x = nx * W;
        let idx = n <= 1 ? 0 : Math.round(((x - 20) / (W - 40)) * (n - 1));
        if (idx < 0) idx = 0;
        else if (idx > n - 1) idx = n - 1;
        const px = typeof ev.x === "number" ? ev.x : nx * (ev.width > 0 ? ev.width : state.trendChartW);
        const py = typeof ev.y === "number" ? ev.y : 0;
        if (ev.width > 0) state.trendChartW = ev.width;
        const tinyMove = Math.abs(px - state.trendPointerX) <= 1 && Math.abs(py - state.trendPointerY) <= 1;
        if (idx === state.trendHover && tinyMove) return;
        state.trendHover = idx;
        state.trendPointerX = px;
        state.trendPointerY = py;
        fire();
      },
      // 注意：ui.canvas 是宿主节点，onHover 会被丢弃；离开清理挂在外层 ui.box 上。
    });

    // 浮层卡片直接叠在图表内（不包 ui.tooltip：其内部 wrapper 宽度会塌，导致整张图被压成一条线）。
    const overlay = [];
    if (hoverIdx >= 0) {
      const p = pts[hoverIdx];
      const rows = [];
      lineModels.forEach(function (m, j) {
        const v = p.models[m.key] || 0;
        if (v <= 0) return;
        rows.push(
          ui.row({ key: "r" + j, w: "full", align: "center", gap: 6 }, [
            ui.box({ key: "dot", w: 8, h: 8, radius: 4, fill: colors[j], shrink: false }),
            ui.text(labels[m.key], {
              key: "n",
              size: 11,
              color: "text-weak",
              grow: 1,
              minW: 0,
              truncate: true,
              noWrap: true,
            }),
            ui.text(fmt.tokens(v), {
              key: "v",
              size: 11,
              weight: "semibold",
              mono: true,
              color: "text-base",
              tabular: true,
              noWrap: true,
              shrink: false,
            }),
          ])
        );
      });
      const TIP_W = 240;
      const tipH = 48 + rows.length * 16;
      const chartW = state.trendChartW > 0 ? state.trendChartW : W;
      let left = state.trendPointerX + 14;
      if (left + TIP_W > chartW - 4) left = state.trendPointerX - TIP_W - 14;
      if (left < 4) left = 4;
      let top = state.trendPointerY - tipH - 12;
      if (top < 4) top = state.trendPointerY + 16;
      if (top + tipH > H - 4) top = Math.max(4, H - tipH - 4);
      overlay.push(
        ui.col(
          {
            key: "trend-tip",
            pin: { left: left, top: top },
            w: TIP_W,
            gap: 2,
            pad: 10,
            radius: 8,
            fill: "surface-1",
            border: "border-base",
            shadow: "floating",
          },
          [
            ui.text(p.fullLabel + " - " + fmt.tokens(p.total) + " tokens", {
              key: "t",
              size: 12,
              weight: "semibold",
              color: "text-strong",
              noWrap: true,
              truncate: true,
            }),
          ].concat(rows)
        )
      );
    }
    const chart = ui.box(
      {
        key: "chart",
        w: "full",
        h: H,
        mt: 6,
        onHover: function (ev) {
          if (ev && ev.entered === false && state.trendHover >= 0) {
            state.trendHover = -1;
            state.trendPointerX = -1;
            state.trendPointerY = -1;
            fire();
          }
        },
      },
      [gridCanvas, canvas].concat(overlay)
    );

    const ticks = fmt.pickAxisTicks(pts, geo.xs, 11, 14);
    const axis = view.Memo("trend-axis", baseSig, function () {
      return ui.row(
        { key: "axis", w: "full", justify: ticks.length <= 1 ? "center" : "between", align: "center", mt: 6 },
        ticks.map(function (idx) {
          return ui.text(pts[idx].label, { key: "a" + idx, size: 11, color: "text-weaker", noWrap: true });
        })
      );
    });

    return [chart, axis];
  }

  function trendPlaceholder() {
    if (state.heatLoading) return "正在按天统计最近一年的 Token…";
    if (state.heatError) return "热力图数据不可用，暂时无法显示趋势";
    return "暂无趋势数据";
  }

  function renderTrendCard(view, dark, data, baseSig) {
    const palette = palettes(dark);
    const trend = data.trend;
    const children = [
      view.Memo("trend-title", baseSig, function () {
        return ui.text(trend ? trend.title : "Token 趋势图", { key: "title", size: 14, weight: "semibold", color: "text-strong", noWrap: true });
      }),
    ];
    if (!trend) {
      children.push(ui.text(trendPlaceholder(), SMALL, { key: "wait", mt: 12 }));
      return ui.col(CARD, { key: "trend", gap: 0 }, children);
    }
    const lineModels = data.lineModels;
    if (lineModels.length === 0) {
      children.push(ui.text("暂无模型用量记录", SMALL, { key: "empty", mt: 12 }));
      return ui.col(CARD, { key: "trend", gap: 0 }, children);
    }
    const labels = data.labels;
    const colors = palette.chart;

    children.push(
      view.Memo("trend-legend", baseSig, function () {
        return ui.row(
          { key: "legend", w: "full", gap: 16, wrap: true, align: "center", mt: 12 },
          lineModels.map(function (m, i) {
            return ui.row({ key: "lg" + i, gap: 6, align: "center" }, [
              ui.box({ key: "c", w: 10, h: 10, radius: 2, fill: colors[i] }),
              ui.text(labels[m.key], { key: "t", size: 12, color: "text-weak", noWrap: true }),
            ]);
          })
        );
      })
    );
    const parts = renderTrendChart(view, data, colors, baseSig);
    children.push(parts[0]);
    children.push(parts[1]);
    return ui.col(CARD, { key: "trend", gap: 0 }, children);
  }

  // ---------- model usage（环形图 + 明细） ----------
  function renderModelsCard(view, dark, data, baseSig, narrow) {
    const palette = palettes(dark);
    const trend = data.trend;
    const ranked = data.ranked;
    const children = [
      view.Memo("models-title", baseSig, function () {
        return ui.text("模型用量", { key: "title", size: 14, weight: "semibold", color: "text-strong", noWrap: true });
      }),
    ];
    if (!trend) {
      children.push(ui.text(trendPlaceholder(), SMALL, { key: "wait", mt: 12 }));
      return ui.col(CARD, { key: "models", gap: 0 }, children);
    }
    if (ranked.length === 0) {
      children.push(ui.text("暂无模型用量记录", SMALL, { key: "empty", mt: 12 }));
      return ui.col(CARD, { key: "models", gap: 0 }, children);
    }

    const colors = palette.chart;
    const labels = data.labels;
    const total = ranked.reduce(function (sum, m) { return sum + m.tokens; }, 0);
    const items = ranked.map(function (m, i) {
      return {
        key: m.key,
        label: m.other ? "其他模型" : labels[m.key],
        color: m.other ? "text-weaker" : colors[i],
        tokens: m.tokens,
        share: m.share,
      };
    });

    let hoverItem = null;
    for (let hi = 0; hi < items.length; hi++) {
      if (items[hi].key === state.hoverModel) {
        hoverItem = items[hi];
        break;
      }
    }

    const progress = state.reducedMotion ? 1 : Math.max(0, Math.min(1, state.anim));
    const shapes = [];
    if (items.length === 1) {
      const singleStroke = hoverItem === items[0] ? palette.chartHover[0] : items[0].color;
      if (progress >= 1) {
        shapes.push({
          kind: "circle",
          center: [112, 112],
          radius: DONUT_R,
          stroke: singleStroke,
          strokeWidth: DONUT_W,
          cap: "butt",
          join: "round",
        });
      } else {
        const sweep = Math.PI * 2 * progress;
        if (sweep > 0.001) {
          shapes.push({
            kind: "arc",
            center: [112, 112],
            radius: DONUT_R,
            startAngle: -Math.PI / 2,
            endAngle: -Math.PI / 2 + sweep,
            stroke: singleStroke,
            strokeWidth: DONUT_W,
            cap: "butt",
            join: "round",
          });
        }
      }
    } else {
      let angle = -Math.PI / 2;
      const totalAngle = Math.PI * 2 * progress;
      items.forEach(function (m, i) {
        const sweep = m.share * totalAngle;
        if (sweep > 0.0008) {
          const gap = Math.min(DONUT_GAP, sweep * 0.3);
          const a0 = angle + gap;
          const a1 = angle + sweep - gap;
          if (a1 > a0) {
            shapes.push({
              kind: "arc",
              center: [112, 112],
              radius: DONUT_R,
              startAngle: a0,
              endAngle: a1,
              stroke: m === hoverItem && i < palette.chartHover.length ? palette.chartHover[i] : m.color,
              strokeWidth: DONUT_W,
              cap: "butt",
              join: "round",
            });
          }
        }
        angle += sweep;
      });
    }

    // 按归一化指针位置判断落在哪个扇区（viewBox 224×224）。
    function donutHit(ev) {
      if (!ev || typeof ev.nx !== "number" || typeof ev.ny !== "number") return "";
      const dx = ev.nx * 224 - 112;
      const dy = ev.ny * 224 - 112;
      const r = Math.sqrt(dx * dx + dy * dy);
      if (r < DONUT_R - DONUT_W / 2 || r > DONUT_R + DONUT_W / 2) return "";
      if (items.length === 1) return items[0].key;
      let a = Math.atan2(dy, dx);
      if (a < -Math.PI / 2) a += Math.PI * 2;
      const totalAngle = Math.PI * 2 * progress;
      let start = -Math.PI / 2;
      for (let i = 0; i < items.length; i++) {
        const sweep = items[i].share * totalAngle;
        if (sweep > 0.0008 && a >= start && a < start + sweep) return items[i].key;
        start += sweep;
      }
      return "";
    }

    const donutCanvas = ui.canvas({
      key: "donut-canvas",
      w: 224,
      h: 224,
      viewBox: [224, 224],
      shapes: shapes,
      role: "img",
      label: "模型用量占比环形图",
      onPointerMove: function (ev) {
        const key = donutHit(ev);
        if (key === state.hoverModel) return;
        state.hoverModel = key;
        fire();
      },
      onHover: function (ev) {
        if (ev && ev.entered === false && state.hoverModel) {
          state.hoverModel = "";
          fire();
        }
      },
    });
    const donutCenter = view.Memo("donut-center", baseSig, function () {
      // 只覆盖内孔区域（对角半径 < 63），避免挡住环形区域上的 canvas 指针事件。
      return ui.col(
        { key: "donut-center", pin: { left: 68, top: 68, right: 68, bottom: 68 }, center: true, gap: 0 },
        [
          ui.text(fmt.tokens(total), { key: "v", size: 13, weight: "semibold", color: "text-strong", noWrap: true }),
          ui.text("tokens", { key: "u", size: 11, color: "text-weaker", noWrap: true }),
        ]
      );
    });
    const donutBox = ui.box({ key: "donut", w: 224, h: 224 }, [donutCanvas, donutCenter]);
    const tipProps = { key: "donut-tip", side: "top", gap: 6 };
    let tipContent;
    if (hoverItem) {
      tipProps.open = true;
      tipContent = ui.col({ key: "tip", gap: 2 }, [
        ui.text(hoverItem.label, { key: "t", size: 12, weight: "semibold", noWrap: true }),
        ui.rich(
          [
            { text: "● ", color: hoverItem.color },
            { text: fmt.tokens(hoverItem.tokens) + " tokens  ", color: "text-weak" },
            { text: fmt.sharePercent(hoverItem.share), color: "text-weaker", mono: true },
          ],
          { key: "r", size: 12, noWrap: true }
        ),
      ]);
    } else {
      tipProps.disabled = true;
      tipContent = ui.text("", { key: "tip-empty", size: 12 });
    }
    const donut = ui.tooltip(tipProps, [donutBox, tipContent]);

    // 明细列表不随动画变化，局部 memo 避免每帧重建。
    const listNode = view.Memo("models-list", baseSig, function () {
      const listChildren = [];
      items.forEach(function (m, i) {
        if (i > 0) listChildren.push(ui.box({ key: "sep" + i, w: "full", h: 1, fill: "border-weak" }));
        listChildren.push(
          ui.col({ key: "row" + i, w: "full", gap: 2, py: 8 }, [
            ui.row({ key: "top", w: "full", align: "center", gap: 8 }, [
              ui.box({ key: "dot", w: 10, h: 10, radius: 2, fill: m.color, shrink: false }),
              ui.text(m.label, { key: "name", size: 12, mono: true, color: "text-base", grow: 1, minW: 0, truncate: true, noWrap: true }),
              ui.text(fmt.sharePercent(m.share), {
                key: "pct",
                size: 12,
                mono: true,
                color: "text-weaker",
                tabular: true,
                noWrap: true,
                shrink: false,
              }),
            ]),
            ui.row({ key: "val", w: "full", pl: 18, align: "center" }, [
              ui.text(fmt.tokens(m.tokens), { key: "v", size: 12, color: "text-weaker", tabular: true, noWrap: true }),
              ui.text(" tokens", { key: "u", size: 11, color: "text-weaker", noWrap: true }),
            ]),
          ])
        );
      });
      return ui.col({ key: "list", grow: 1, minW: 240, gap: 0 }, listChildren);
    });

    children.push(
      ui.row({ key: "usage", w: "full", gap: narrow ? 14 : 24, align: "center", wrap: true, mt: 14, px: 6 }, [
        ui.box({ key: "donut-col", grow: 1, minW: 240, center: true }, [donut]),
        listNode,
      ])
    );
    return ui.col(CARD, { key: "models", gap: 0 }, children);
  }

  // ---------- header actions（标题右上角：更新于 + 刷新） ----------
  function renderHeaderActions() {
    const busy = state.statsLoading || state.heatLoading;
    const label = busy ? "更新中…" : state.statsAt ? "更新于 " + fmt.clock(state.statsAt) : "";
    // 宿主把 header actions 顶对齐到标题行，向下平移一点与描述行/卡片间距更协调。
    return ui.row({ key: "usage-actions", align: "center", gap: 12, offset: { x: 0, y: 16 } }, [
      ui.badge({ key: "local-badge", text: "本机用量", variant: "neutral", standard: true }),
      ui.text(label, { key: "updated", size: 12, color: "text-weaker", tabular: true, noWrap: true }),
      ui.button({
        key: "refresh",
        text: "刷新",
        icon: busy ? "usage-stats:refresh-spin" : "refresh",
        variant: "outline",
        size: "small",
        onPress: retryAll,
      }),
    ]);
  }

  // ---------- page ----------
  function renderPage(view, narrow) {
    const dark = view.dark === true;
    if (state.stats === null && !state.statsLoading && !state.statsError) {
      task.delay(0, function () {
        ensureFresh(false);
      });
    }
    if (state.animPending && !state.reducedMotion && state.stats && state.heat && !state.statsLoading && !state.heatLoading) {
      state.animPending = false;
      task.delay(0, function () {
        startAnim();
      });
    }

    // 非动画状态的签名：只有它变化时，静态区块与图表外壳才重新构建（动画每帧只重画两个 canvas）。
    const baseSig = [
      dark ? "d" : "l",
      narrow ? "n" : "w",
      state.range,
      state.statsRange,
      state.heatMode,
      state.statsAt,
      state.lifetimeAt,
      state.heatAt,
      state.stats ? 1 : 0,
      state.lifetime ? 1 : 0,
      state.heat ? 1 : 0,
      state.statsLoading ? 1 : 0,
      state.heatLoading ? 1 : 0,
      state.lifetimeLoading ? 1 : 0,
      state.statsError,
      state.lifetimeError,
      state.heatError,
    ].join("|");

    // 首屏就渲染完整骨架（占位高度与最终一致），避免数据到达后顶部高度突变触发宿主的滚动锚定。
    // 顶部静态块（摘要、热力图、范围、概览）不随动画变化，整体 memo；heatHover 只影响热力图列高亮，单独进签名。
    const top = view.Memo("usage-top", baseSig + "|" + state.heatHover, function () {
      const blocks = [];
      const lifetime = state.lifetime || (state.range === "all" ? state.stats : null);
      blocks.push(renderSummary(lifetime, narrow));
      const err = state.statsError || (!lifetime && state.lifetimeError) || "";
      if (err) blocks.push(renderError(err, retryAll, "stats-error"));
      blocks.push(renderHeatCard(dark, narrow));
      blocks.push(renderRangeRow());
      blocks.push(renderRangeOverview(state.stats, narrow));
      return ui.col({ key: "usage-top", w: "full", gap: 16 }, blocks);
    });

    const data = animData(baseSig);
    // 底部刷新行与范围脚注也不随动画变化。
    const bottom = view.Memo("usage-bottom", baseSig, function () {
      let note = "";
      if (state.stats && state.stats.range && state.stats.range.from && state.stats.range.to) {
        note = "统计范围 " + fmt.dateTime(state.stats.range.from) + " 至 " + fmt.dateTime(state.stats.range.to);
      }
      if (!note) return ui.box({ key: "usage-bottom", w: "full" });
      return ui.row({ key: "usage-bottom", w: "full", align: "center" }, [
        ui.text(note, { key: "range-note", size: 12, color: "text-weaker", noWrap: true, truncate: true }),
      ]);
    });
    const blocks = [
      top,
      renderTrendCard(view, dark, data, baseSig),
      renderModelsCard(view, dark, data, baseSig, narrow),
      bottom,
    ];
    return ui.col({ key: "usage-page", w: "full", gap: 16 }, blocks);
  }

  function renderCrash(e, where) {
    let detail = "";
    try {
      detail = e && e.stack ? String(e.stack) : String(e);
    } catch (x) {
      detail = "无法读取错误信息";
    }
    const diag =
      "init=0.1.0 where=" + where +
      " stats=" + (state.stats ? "yes" : "no") +
      " heat=" + (state.heat ? "yes" : "no") +
      " buildTrend=" + typeof fmt.buildTrend +
      " buildActivityGrid=" + typeof fmt.buildActivityGrid;
    return ui.col({ w: "full", gap: 8, pad: 12, radius: 12, fill: "status-danger-bg" }, [
      ui.text("用量统计渲染出错", { key: "t", size: 13, weight: "semibold", color: "status-danger" }),
      ui.text(diag, { key: "d", size: 12, color: "status-danger", wrap: true, selectable: true }),
      ui.text(detail || "未知错误", { key: "e", size: 12, color: "status-danger", wrap: true, selectable: true }),
    ]);
  }

  ctx.AddSettingsPage({
    id: "usage",
    title: "用量统计",
    description: "查看本机 Token 消耗、费用与模型分布",
    icon: ICON,
    renderActions: function () {
      try {
        return renderHeaderActions();
      } catch (e) {
        return null;
      }
    },
    render: function (view) {
      try {
        state.reducedMotion = view.reducedMotion === true;
        const narrow = isNarrow();
        const version =
          "0.1.0|" +
          changed.Version() +
          "|" +
          (view.dark === true ? "d" : "l") +
          "|" +
          (view.reducedMotion === true ? "r" : "m") +
          "|" +
          (narrow ? "n" : "w");
        return view.Memo("usage-page", version, function () {
          try {
            return renderPage(view, narrow);
          } catch (e) {
            return renderCrash(e, "renderPage");
          }
        });
      } catch (e) {
        return renderCrash(e, "render");
      }
    },
  });

  ctx.AddSlot({
    id: "usage-entry",
    at: "sidebar.footer",
    order: 0,
    render: function () {
      return ui.col({ key: "usage-entry-wrap", w: "full", px: 8, pb: 6 }, [
        ui.row(
          {
            key: "usage-entry",
            w: "full",
            align: "center",
            gap: 8,
            px: 8,
            py: 6,
            radius: 6,
            hover: "surface-hover",
            press: "surface-press",
            cursor: "pointer",
            focusable: true,
            role: "button",
            label: "用量统计",
            hoverGroup: true,
            hoverGroupColor: "text-strong",
            onPress: openUsage,
          },
          [
            ui.icon(ICON, { key: "icon", size: 16, color: "icon-weak", hoverGroupColor: "icon-strong" }),
            ui.text("用量统计", {
              key: "label",
              size: 13,
              weight: "medium",
              color: "text-weak",
              hoverGroupColor: "text-strong",
            }),
          ]
        ),
      ]);
    },
  });
});
