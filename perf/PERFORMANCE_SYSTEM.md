# 响应速度可观测 + 可回归体系（第一期）

目标：**用户操作后多久看到反馈**。启动时间只是其中一项；内存 / CPU 作为手段，通过空闲、标签页、关闭项目、流式输出等场景约束，最终体现在 6 类延迟上。

> 范围：第一期在现有 `pnpm perf`（Chromium + 生产构建）里补齐观测、场景和预算；桌面真实多进程 / 多窗口、React commit、强制回流、后台索引长任务放在第二期。

## 0. 响应速度 SLO 与当前基线

| 类别                            | 指标                                                 | 目标                        | 当前基线（`--runs 1`，Chromium）                         |
| ------------------------------- | ---------------------------------------------------- | --------------------------- | -------------------------------------------------------- |
| 1. 启动到可交互                 | `startup.readyMs`                                    | 不回退                      | 138 ms                                                   |
| 1. 启动后首次快捷键             | `startupInteractive.firstShortcutMs`                 | < 100 ms                    | **422 ms**（首帧后立即按快捷键，等待 deferred features） |
| 1. 启动后打开文件               | `startupInteractive.openFileMs`                      | < 150 ms                    | 60 ms                                                    |
| 2. 输入                         | `typing.p95Ms` / `maxMs`                             | p95 < 16 ms / max < 33 ms   | 见完整 perf 报告                                         |
| 2. 输入（大文件）               | `typingLarge.p95Ms` / `maxMs`                        | p95 < 16 ms / max < 33 ms   | 见完整 perf 报告                                         |
| 2. 补全                         | `completion.openMs`                                  | 首次 < 100 ms，缓存 < 30 ms | 见完整 perf 报告                                         |
| 3. 标签页切换                   | `tabs.switchP95Ms`                                   | < 33 ms                     | 见完整 perf 报告                                         |
| 3. 工具窗口                     | `toolWindows.maxMs`                                  | < 50 ms                     | 见完整 perf 报告                                         |
| 3. 主题切换                     | `feedback.themeToggleMs`                             | < 100 ms                    | 27 ms                                                    |
| 3. 设置页打开                   | `feedback.settingsOpenMs` / `settingsReopenMs`       | < 100 ms                    | 48 ms / 19 ms                                            |
| 4. 命令面板 / Search Everywhere | `popups.findActionOpenMs` / `searchEverywhereOpenMs` | < 50 ms                     | 见完整 perf 报告                                         |
| 5. 点击到可见反馈               | `feedback.gitLogFeedbackMs`（后端 500 ms）           | < 100 ms                    | 16 ms（内容 554 ms）                                     |
| 6. 流式输出（Agent）            | `agentStream.droppedFramesPct` / `tbtMs`             | 掉帧 < 2%，无长任务         | 1.2%–2.5% / 0 ms（预算暂设 4% 防回退）                   |
| 6. 流式输出（终端）             | `terminalSoak.droppedFramesPct` / `tbtMs`            | 掉帧 < 2%，无长任务         | 0% / 0 ms                                                |
| 6. 流式输出（Run Console）      | `consoleOutput.droppedFramesPct` / `tbtMs`           | 掉帧 < 2%，无长任务         | 见完整 perf 报告                                         |

> 基线只用于校准和防回退；`startupInteractive.firstShortcutMs = 376–422 ms` 是当前最明确的可交互性缺口，预算暂设为 600 ms 防回退，优化后收紧到 100 ms。`agentStream` 掉帧当前在 1.2%–2.5% 波动，预算暂设 4%，优化后收紧到 2%。

## 1. 观测能力

- [x] 1.1 渲染进程资源快照：JS heap、DOM 节点、listeners、documents、frames、活跃 timer / interval / rAF、长任务
- [x] 1.2 空闲窗口采样：wall time、主线程 CPU 占比（`TaskDuration / wall`）、timer / rAF 唤醒次数（含每秒归一化）、heap 增长、长任务
- [x] 1.3 进程级采样：浏览器进程树 RSS / CPU 时间（Node 侧采样，非 POSIX 平台降级为缺省）
- [x] 1.4 新指标接入现有 `report.json` / `report.md` / `budgets.json` 判定流程
- [x] 1.5 输入延迟指标复用现有 `keydown → next frame`（input-to-next-paint）采集
- [ ] 1.6 INP（Interaction to Next Paint）聚合与长任务归因（第二期）

## 2. 响应速度 perf 场景

- [x] 2.1 `startupInteractive`：首帧后立刻按快捷键、再开命令面板、打开文件（对应“启动到可交互”）
- [x] 2.2 `feedback`：主题切换、设置页冷/热打开、慢后端 Git Log 的“可见反馈 → 内容补齐”（对应“切换 / 异步反馈”）
- [x] 2.3 `idle`：空闲窗口 CPU 接近 0、无持续 timer/rAF 唤醒、heap 不增长（默认 3s，`OPENIDEA_PERF_IDLE_MS` 可跑 5 分钟）
- [x] 2.4 `tabsMemory`：打开 10/20 个标签页后的常驻内存与关闭后的回落（默认 10，`OPENIDEA_PERF_TABS` 可调）
- [x] 2.5 `projectClose`：关闭项目后 heap / DOM / listeners / timer 回落
- [x] 2.6 `agentStream`：Agent 长回复流式输出 + 多会话切换，观测帧、长任务、heap、DOM
- [x] 2.7 `terminalSoak`：终端持续输出，观测帧、长任务、heap / DOM（默认 5s，`OPENIDEA_PERF_TERMINAL_MS` 可跑 10 分钟）
- [x] 2.8 `multiWindow`：打开/关闭第二个工作台窗口的进程树 RSS、主窗口残留（Web harness 近似）
- [x] 2.9 `largeProject` 覆盖说明：UI 用现有 `projectTree` 的 10k 条目；后端用 `perf:rust` 的 `index_100k` / `search_5k`；桌面真实 10 万文件项目留待第二期
- [ ] 2.10 `saveAndSwitchProject`：保存文件、切换项目的完整响应速度场景（需要 perf 构建补 `open_project` 假后端）
- [ ] 2.11 `backgroundIndex`：后台索引 / 分析进行时主线程长任务为 0 个 > 50 ms（需要真实后端或模拟长任务）

## 3. 可回归与验证

- [x] 3.1 为新增指标写入 `perf/budgets.json`（CPU 1x 时强制）
- [x] 3.2 为新增纯逻辑 / 采样解析加单元测试（`perf/lib/resources.test.ts`）
- [x] 3.3 `pnpm typecheck` 与 perf 相关单测通过
- [x] 3.4 跑一轮新场景基线并记录到本文档
- [x] 3.5 更新 `docs/en` / `docs/zh` 的 perf 文档

## 4. 第 1 阶段响应速度优化（下一步实现）

- [ ] 4.1 启动后关键 feature 优先激活：app / editor / keymap / 命令面板 / 项目树操作先 ready，其他分片激活并让出主线程
- [ ] 4.2 缩短首帧后快捷键 replay 延迟：命令面板只依赖 action registry 最小集合
- [ ] 4.3 标签页切换“先框架后 hydrate”：先恢复标题 / 滚动位置 / caret 占位，再异步创建编辑器 / 预览 / 终端
- [ ] 4.4 命令面板 / Search Everywhere 先出最近项或缓存结果，异步补全
- [ ] 4.5 项目树乐观展开：先插入 loading 子节点，再异步拉取
- [ ] 4.6 流式输出按帧合并 + 有界缓冲，隐藏时暂停消费
- [ ] 4.7 清理阻塞交互的同步大计算（JSON.parse / 全量排序 / 全量搜索 / 布局读取）

## 5. 第二期（暂不在本期实现）

- [ ] 5.1 Tauri 主进程 / WebView / Rust 后端 / 插件进程的 RSS、PSS、CPU 占用与线程数
- [ ] 5.2 活跃后台任务数、IPC 消息数/秒、慢 IPC 列表
- [ ] 5.3 React commit 次数、强制回流次数、INP 归因
- [ ] 5.4 每个功能模块 / 缓存的独立内存贡献
- [ ] 5.5 桌面真实 10 万文件项目、真实多窗口、保存/切项目、后台索引长任务
- [ ] 5.6 性能 CI 门禁：每个 PR 跑预算，回退即失败

## 运行方式

```sh
pnpm perf -- --list
pnpm perf -- --only startupInteractive,feedback --runs 3
pnpm perf -- --only idle,tabsMemory,projectClose,agentStream,terminalSoak,multiWindow --runs 3
OPENIDEA_PERF_IDLE_MS=300000 pnpm perf -- --only idle --runs 1 --warmup 0
OPENIDEA_PERF_TABS=20 pnpm perf -- --only tabsMemory
OPENIDEA_PERF_TERMINAL_MS=600000 pnpm perf -- --only terminalSoak --runs 1 --warmup 0
```
