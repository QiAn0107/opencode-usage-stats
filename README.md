# 用量统计（opencode-usage-stats）

OpenCode Desktop（Rune）的设置页插件，按 ZCode「应用用量」风格展示本机 OpenCode 的 Token 消耗、模型分布与活动热力图。

- 插件 id：`usage-stats`
- 当前版本：`0.0.8`
- 宿主契约：`1.22`（Desktop 2.7.0 实际为 1.23）
- 需要连接 OpenCode 本地 server

## 功能

- **摘要条**（lifetime）：累计 Token、峰值 Token、最长会话、当前连续、最长连续
- **Token 活动热力图**：52 列 × 7 行，4 级蓝色色阶；每日 / 每周 / 累计三种模式；月份标签与悬停提示
- **时间范围**：近 7 日 / 近 30 日 / 全部
- **范围概览卡**：Token、费用、缓存命中率、会话、请求、步数
- **模型趋势**：top 6 模型平滑折线；`全部` 时按月聚合，其余按日；逐点富内容 tooltip；绘制动画约 1 秒
- **模型用量**：环形图 + 明细列表，超过 6 个模型合并为「其他模型」；环形图动画约 1 秒
- 右下角「更新于 HH:mm」+ 刷新按钮、统计范围脚注
- 侧边栏底部「用量统计」入口
- 深色主题、减少动态效果（`reducedMotion`）适配

可通过 `preview.html`（ZCode 风格视觉原型，浏览器直接打开）对照界面效果。

## 安装与更新

Desktop 实际加载的是插件目录里的副本，而不是本仓库目录：

1. 把 `init.js`、`data.js`、`format.js`、`plugin.toml`、`icons/` 复制到插件目录，例如本机为：
   `C:\Users\QiAn\AppData\Roaming\rune-opencode.stable\plugins\usage-stats\`
2. 在 Desktop 打开 **Settings → Extensions → Plugins → 用量统计 → Reload**（或重启 Desktop）。文件哈希变化时可能弹出重新启用确认，确认即可。
3. 打开 **Settings → 用量统计**。

修改仓库源文件后必须重新同步到插件目录再 Reload；`preview.html` 与 `AGENTS.md` 不需要复制进插件目录。

## 目录结构

| 文件 | 说明 |
| --- | --- |
| `init.js` | 插件入口（`plugin.defineWindow`）：状态、请求、动画、设置页与侧边栏入口；含渲染异常兜底 `renderCrash` |
| `data.js` | `loadStats`（统计接口）与 `loadHeatmap`（会话列表 + 消息扫描） |
| `format.js` | 格式化、热力图网格、趋势聚合、色板与标签；时区通过 `setUtcOffsetProvider` 注入 |
| `plugin.toml` | 插件清单（id、名称、版本、契约、入口） |
| `preview.html` | ZCode 风格视觉原型，仅供对照 |
| `icons/stats.svg` | 插件图标（`usage-stats:stats`） |
| `AGENTS.md` | 面向开发代理的仓库约定、宿主 UI 坑与验证方式 |

## 数据口径

- **摘要条、热力图、趋势、模型分布**：`loadHeatmap` 拉取 `/api/session` 会话列表，再扫描每个会话近 365 天的 `assistant` 与 `compaction` 消息（`limit=200&order=desc` 分页，并发 6），按本地日累计 Token、assistant 轮数与每日 × 模型 Token。
- **范围概览卡**：来自 `/api/experimental/session/stats?tools=none[&from=...]`；`全部` 的返回同时作为摘要条的 lifetime 数据，非全部范围会额外请求一次 `all`。
- **模型名**：`provider/id`，不显示思考等级（`#max`、`#high` 等 `variant` 后缀）；同一模型不同等级合并统计。
- **最长会话**：近一年消息中，相邻消息间隔不超过 1 小时的连续时段里最长的一段（跨天续聊会被拆分）。
- **日期边界**：热力图、每日趋势与连续天数按本地零点分桶；宿主 JS 引擎的 `Date` 在 Windows 上按 UTC 运行，本地时区偏移取自宿主 `System.UtcOffset`。
- 趋势/模型分布与概览卡来源不同，数值可能有细微差异属正常。

## 开发与验证

无构建步骤、无 `package.json`、无测试框架。

```bash
node --check init.js && node --check data.js && node --check format.js
```

模拟宿主自检与契约校验脚本位于系统临时目录（在仓库根目录运行）：

```bash
# 模拟宿主：加载/范围切换/热力图模式/刷新/侧栏/深色/reducedMotion/错误重试/动画 memo
node "C:/Users/QiAn/AppData/Local/Temp/opencode/usage-stats-selfcheck.js"

# 同时对照 Desktop 2.7.0 的 contract.json 校验 props/枚举/颜色 token/canvas shapes
USAGE_CONTRACT_CHECK=1 node "C:/Users/QiAn/AppData/Local/Temp/opencode/usage-stats-selfcheck.js"

# data.js 假请求测试（最长会话分段、每日统计）
node "C:/Users/QiAn/AppData/Local/Temp/opencode/usage-data-session-check.js"
```

契约校验依赖同目录的 `usage-contract-check-lib.js` 与 `contract-2.7.0.json`。真实渲染只能在 Desktop Reload 后由人查看；开发代理无法直接操作 Desktop UI。

## 限制

- 仅面向 OpenCode Desktop（窗口半边插件），依赖宿主 `@opencode/plugin` / `@opencode/ui` 提供的 API，不能独立运行。
- 热力图悬停使用宿主原生 `help` 单行提示，不是原型里的两行深色浮层。
- 首次打开或刷新需要扫描近一年会话消息，数据量大时需要等待；单个会话读取失败会在热力图下方提示。
- 时区偏移按 UTC 日缓存，对无夏令时地区准确；有夏令时的时区在切换日附近可能有 1 小时误差。
- 若宿主不提供 `System.UtcOffset`，时间会回退为 UTC 显示。
