# AGENTS.md

OpenCode Desktop（Rune）设置页插件「用量统计」。无 `package.json`、无构建/测试框架、无 lint；`plugin.toml` 的 `entry = "init.js"`，`contract = "1.22"`（本机 Desktop 2.7.0 实际为 1.23）。

## 文件

- `init.js` — 插件入口（`plugin.defineWindow`）：状态、请求、动画、`AddSettingsPage("usage")` 设置页与 `AddSlot("usage-entry", sidebar.footer)` 侧栏入口；`renderCrash` 把渲染异常显示成红字。
- `data.js` — `loadStats`（stats API）与 `loadHeatmap`（会话列表 + 消息扫描）；导出 `modelName`、`buildStatsPath`、`loadStats`、`listSessions`、`loadHeatmap`。
- `format.js` — 格式化、热力图网格、趋势聚合、色板与标签；本地时区偏移通过 `setUtcOffsetProvider` 注入。
- `preview.html` — ZCode 风格视觉原型，仅供对照，不随插件部署。
- `icons/stats.svg` — 图标 `usage-stats:stats`。

## 改动后必须同步 + 重载

Desktop 实际加载的是安装副本，不是本目录：

`C:\Users\QiAn\AppData\Roaming\rune-opencode.stable\plugins\usage-stats\`

改完把 `init.js data.js format.js plugin.toml`（icons 变更时连同 `icons/`）复制过去并用 `cmp` 确认一致；不要复制 `preview.html`。Desktop 启动无 `--plugin-hot`，必须让用户在 **Settings → Extensions → Plugins → 用量统计 → Reload**（文件哈希变化可能弹重新启用确认），再打开 Settings → 用量统计。

改版本时同步 `plugin.toml` 的 `version` 与 `init.js` 中两处版本字符串（`renderCrash` 诊断行、顶层 `view.Memo` 的 version）。

## 宿主 UI 坑（均踩过，务必遵守）

- `ui.box` 在宿主实现里是横向 Row（contract 文档「子节点叠放」不成立）。叠放/覆盖层必须用 `pin: { left: 0, top: 0, right: 0, bottom: 0 }` 绝对定位（环形图中心文字、趋势图网格/曲线/tooltip 命中层）；pin 的节点不再设 `w`/`h`。
- 枚举与 props 必须严格符合 contract：`justify` 只接受 `start | center | end | between`（没有 `space-between`）。非法值会让宿主记渲染失败并显示通用「设置渲染失败」，JS `try/catch` 兜底（`renderCrash`）救不了。可选 props 不要传值为 `undefined` 的字段，按需往对象里加。
- 宿主 JS 引擎（psychoscript）的 `Date` 在 Windows 上取不到本地时区 → 全是 UTC（`getHours()` 返回 UTC 小时）。本地时间通过注入的 `System.UtcOffset(ms)`（秒）→ `fmt.setUtcOffsetProvider`；`format.js` 内一律「时间戳 + 偏移 + `getUTC*`/`Date.UTC`」，不要用 `getHours()`、`new Date(y, m, d)` 或 `getTimezoneOffset()`。
- `ui.canvas` 的 `arc`/`circle` 必须带 `join: "round"`（触发 styled 描边；否则弧线有放射状白缝）。形状坐标按 `viewBox` 缩放；pin 覆盖层 canvas 不设 `w`/`h`。
- 首屏必须渲染完整骨架且顶部块高度从首帧起稳定（热力图卡 `minH: 208`、格子固定 `h: 11` 而非 `aspect: 1`）。若首屏只有 loading、数据到达后顶部才插入内容，宿主 scroll anchoring 会把页面滚到下方，摘要/热力图看似消失。
- 动画每帧只重建 canvas：不随动画变化的部分用局部 `view.Memo(key, version, build)`（`baseSig` 为非动画状态签名，`anim`/`changed.Version()` 不要进子块 version）；曲线几何在 `animData` 预计算、`curvePath` 按进度截取，虚线网格单独 memo canvas；`ANIM_STEP_MS = 16`。
- 改任何 `ui.*` 用法后跑 contract 校验（见「验证」）。

## 数据口径

- 摘要条、热力图、趋势、模型分布来自 `loadHeatmap` 的消息扫描：`/api/session?limit=1000` 分页 → 每会话 `assistant` 与 `compaction` 消息（`/api/session/<id>/message?type=...&limit=200&order=desc`，仅首页带 `order`，后续只带 `type` + `cursor`），只扫近 365 天；并发 6。
- 模型名 = `provider/id`，**不含 `#variant` 思考等级**（`data.js` `modelName`；同模型不同等级合并）。显示名由 `format.js` `modelLabels`/`shortModelName` 缩短（同名冲突保留全名）。
- 每日分桶用本地日 `fmt.dayKey`；趋势 `all` 为最近 12 个自然月，`7d/30d` 为最近 N 个本地日。
- 「最长会话」= 近一年消息里相邻间隔 ≤ 1 小时（`SESSION_GAP_MS`）的最长连续时段（`onCreated` 收集 assistant + compaction 时间）；不是会话的 `updated - created`。
- 范围概览卡数字来自 stats API `/api/experimental/session/stats?tools=none[&from=...]`。`all` 的 stats 同时作为摘要条 lifetime 数据；`7d/30d` 会额外请求一次 `all` 作为 lifetime。
- 摘要/热力图/趋势/模型来自消息扫描，概览卡来自 stats API，两者口径可能有细微差异属正常。

## 验证

- 语法：`node --check init.js && node --check data.js && node --check format.js`
- 临时目录里有三个自检脚本（若已不存在需重建同等检查；在项目目录运行，依赖 cwd 为项目根）：
  - 模拟宿主自检：`node "C:/Users/QiAn/AppData/Local/Temp/opencode/usage-stats-selfcheck.js"`（mock `@opencode/plugin`、`@opencode/ui`、`ctx`、`server`；覆盖加载/范围/热力图模式/刷新/侧栏/深色/reducedMotion/错误重试/动画 memo）
  - 契约校验：`USAGE_CONTRACT_CHECK=1 node "C:/Users/QiAn/AppData/Local/Temp/opencode/usage-stats-selfcheck.js"`（需同目录 `usage-contract-check-lib.js` 与 `contract-2.7.0.json`；校验 props 名、枚举、颜色 token、canvas shapes、rich segments、tooltip 子节点数）
  - 数据层：`node "C:/Users/QiAn/AppData/Local/Temp/opencode/usage-data-session-check.js"`
- 真实渲染只能由用户在 Desktop Reload 后查看；agent 无法操作 Desktop UI。页面出现通用「设置渲染失败」时优先怀疑 contract 非法枚举/props，而不是 JS 逻辑。
- 宿主参考源码（本地临时解压，或按 tag 在线查 `anomalyco/opencode` v2.7.0）：`C:\Users\QiAn\AppData\Local\Temp\opencode\opencode-2.7.0\packages\desktop`，含 `crates/opencode-plugin-spec/contract.json`、`crates/opencode-plugin-spec/docs/api.md`、`plugins/opencode.d.ts`、`apps/desktop/src/plugin_host`、`plugins/*.js` 内置插件示例。布局/形状在 `anomalyco/rune` rev `68bbb641ccfa3d4f0539004b57fbacc8cc7c52cd`，JS 引擎在 `anomalyco/psychoscript` rev `8e22e3f360341c831c7483b6fa3589da310fd180`。
