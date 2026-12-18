# P051 预热窗 WarmupMap｜实施计划书

**副标题：14 张原子任务卡、独立数学 Oracle、离线可视化与发布证据合同**

| 项目字段 | 冻结值 |
|---|---|
| PROJECT_ID | `P051` |
| SLUG | `warmupmap` |
| SPEC_VERSION | `1.0.0` |
| 计划日期 | 2026-11-29 |
| 计划状态 | `READY_FOR_DISPATCH / NO_CODE_BUILT` |
| 权威产品契约 | `PROJECT_BOOK.md` 1.0.0 |
| 目标工时 | 60h 施工 + 6h 风险储备 = 66h |
| 目标周期 | 单人两周 |
| 调度 Owner | Muse |
| 产品许可证 | MIT |

> 本计划中的任务 PASS、性能阈值、测试数量均为待执行验收门槛，不是已运行结果。Muse 只调度、运行门禁、核对证据和归档；业务代码、测试脚本、修复、文档排版和构建由 Muse 已有且实测可用的免费模型平台完成。

---

## 0. 开工总指令与不可变决定

### 0.1 GO 决定

P051 WarmupMap 正式 `GO`。只实施 `PROJECT_BOOK.md` 1.0.0 中定义的 MVP，不重新开放选题，不把项目扩成回测引擎。

### 0.2 开工硬门槛

以下全部满足后才能派发 `P051-T001`：

1. `PROJECT_BOOK.md`、`PROJECT_BOOK.docx`、`IMPLEMENTATION_PLAN.md`、`IMPLEMENTATION_PLAN.docx` 四个实体非空、版本一致、DOCX 章节与 Markdown 对齐。
2. 四个文件和规格 ZIP 已真实归档到 `agent project auto/P051-warmupmap/`。
3. Muse 已记录当前 VM 的真实 OS、CPU、内存、Node/npm、浏览器、Git 和工作区绝对路径。
4. Muse 已从自己实测可用的免费模型清单分配任务工种；不得臆造模型名称、额度或要求新账号。
5. 已创建 Git 仓库或确认现有工作树；每张任务卡只有一个 base commit 和明确文件所有权。

### 0.3 不可变产品决策

1. 纯静态本地 Web 应用，Node 24.x、React 19.x、TypeScript 5.x、Vite 7.x；精确版本以 T001 实测和 lockfile 冻结。
2. 只有一个 Dedicated Web Worker；不引入后台服务、数据库或远程 API。
3. 输入时间必须是带时区 ISO-8601，统一转 UTC 毫秒；禁止无时区时间戳。
4. K 线区间为 `[openAt, closeAt)`；`availableAt >= closeAt`。
5. v1 指标只有 SMA、SMA-seeded EMA、RSI-Wilder；指标节点之间只允许同 timeframe 依赖。
6. Strategy Gate 是 AND：全部 `requiredIndicators` 有效才允许生成信号。
7. 信号在 base bar close 评估，最早执行在下一根 base bar open。
8. v1 不自动重采样，不接交易所日历，不解析任意策略源码。
9. 用户数据只在浏览器内存中处理；不上传、不遥测、不写本地持久化。
10. 合成数据 + 独立 Oracle + 自动化测试；零真人参与。
11. 测试未跑之前全部标记 `NOT_VERIFIED`；不得把计划阈值写成实测成绩。

---

## 1. 阶段、工时与退出门槛

| 阶段 | 任务 | 工时 | 交付 | 阶段退出门槛 |
|---|---|---:|---|---|
| S0 契约与环境 | T001–T003 | 12h | 工程骨架、类型契约、固定样本、独立 Oracle | 环境记录完整；schema 冻结；核心样本真值可独立复算 |
| S1 算法内核 | T004–T006 | 17h | DAG、指标计算、时间可用性和样本损失 | 数学、链式依赖、无前视时间对齐全部通过 |
| S2 数据 I/O | T007 | 5h | JSON / CSV 导入、报告导出、合成预设 | 合法输入可复现导入和导出；非法输入明确拒绝 |
| S3 视觉交互 | T008–T009 | 10h | 依赖图、时间轴、样本损失地图 | 关键时间点与算法报告一致；UI 无阻塞 |
| S4 质量审查 | T010–T012 | 13h | 单测、Oracle parity、E2E、离线/性能、独立审查 | 核心测试全过；无 P0/P1；审查证据齐备 |
| S5 发布冻结 | T013–T014 | 3h | README、MIT、依赖清单、源码包、SHA、证据索引 | 可重建、可运行、哈希一致、交付结构完整 |
| 风险储备 | 预留 | 6h | 只用于真实阻断修复 | 不得用于无关功能扩张 |
| **总计** |  | **66h** |  |  |

### 1.1 依赖图

```text
T001 环境与骨架
  └── T002 Schema / 类型 / 校验
        ├── T003 独立 Oracle 与固定样本
        └── T004 DAG 与拓扑排序
              └── T005 指标计算内核
                    └── T006 时间对齐与样本损失
                          ├── T007 JSON/CSV I/O 与预设
                          ├── T008 依赖图 UI
                          └── T009 时间轴 / Loss Map
                                └── T010 单测与属性测试
                                      └── T011 E2E / Offline / Perf
                                            └── T012 独立代码审查
                                                  └── T013 文档 / MIT / 构建
                                                        └── T014 冻结与交付
```

T003 Oracle 必须由独立会话/不同工种编写，不得直接复制 T005 的实现逻辑。T008、T009 可在 T006 契约冻结后并行，但不得同时修改相同文件。

---

## 2. 环境发现、技术栈与固定命令

### 2.1 T001 环境采集

Linux/macOS：

```bash
uname -a
node -v
npm -v
node -p "process.platform + ' ' + process.arch"
git --version
```

Windows PowerShell：

```powershell
Get-ComputerInfo | Select-Object WindowsProductName, WindowsVersion, OsArchitecture
node -v
npm -v
node -p "process.platform + ' ' + process.arch"
git --version
```

记录 CPU 核数、内存、浏览器版本、Playwright 可用浏览器、工作目录绝对路径和可用磁盘。若只在 Linux VM 实测，Windows 必须写 `NOT_TESTED`，不能用源码静态检查冒充 Windows 实跑。

### 2.2 版本策略

- Node.js 24.x；React 19.x；TypeScript 5.x；Vite 7.x。
- Vitest、Playwright 采用与当前工具链兼容的稳定版本。
- 所有依赖写入 `package-lock.json`；CI/验收使用 `npm ci`。
- 不使用 CDN、远程字体、运行时外部 JS 或在线 API。
- 不为一个小型 SVG 图表引入重量级可视化框架；依赖图、时间轴和损失图使用 SVG。
- 精确版本由 T001 的实际兼容结果冻结；不得在后续任务中无审批升级主版本。

### 2.3 固定 npm scripts

```json
{
  "scripts": {
    "dev": "vite",
    "typecheck": "tsc --noEmit",
    "test": "vitest run",
    "test:watch": "vitest",
    "build": "vite build",
    "preview": "vite preview",
    "test:e2e": "playwright test",
    "verify:release": "node scripts/verify_release.mjs"
  }
}
```

固定门禁顺序：

```bash
npm ci
npm run typecheck
npm run test
npm run build
npm run test:e2e
npm run verify:release
```

任何命令失败都必须保留原始退出码和完整日志；禁止用 `|| true` 或吞掉异常制造 PASS。

---

## 3. 工作区布局与文件所有权

```text
projects/P051-warmupmap/
├── package.json
├── package-lock.json
├── tsconfig.json
├── vite.config.ts
├── playwright.config.ts
├── README.md
├── LICENSE
├── THIRD_PARTY_NOTICES.md
├── src/
│   ├── core/
│   │   ├── types.ts
│   │   ├── validate.ts
│   │   ├── graph.ts
│   │   ├── indicators.ts
│   │   ├── availability.ts
│   │   ├── analyze.ts
│   │   └── report.ts
│   ├── fixtures/
│   │   ├── presets.ts
│   │   └── synthetic.ts
│   ├── io/
│   │   ├── json.ts
│   │   └── csv.ts
│   ├── worker/
│   │   ├── protocol.ts
│   │   └── warmup.worker.ts
│   └── ui/
│       ├── App.tsx
│       ├── DataPanel.tsx
│       ├── DependencyGraph.tsx
│       ├── Timeline.tsx
│       ├── LossMap.tsx
│       └── styles.css
├── tests/
│   ├── core/
│   ├── oracle/
│   └── e2e/
├── scripts/
│   ├── verify_release.mjs
│   └── build_fixtures.mjs
├── docs/
│   ├── ARCHITECTURE.md
│   ├── TEST_PLAN.md
│   └── KNOWN_LIMITATIONS.md
└── evidence/
    ├── environment/
    ├── tests/
    ├── screenshots/
    ├── reviews/
    ├── hashes/
    └── REVIEW_INDEX.md
```

### 3.1 文件所有权

| 文件/目录 | 主任务 | 其他任务限制 |
|---|---|---|
| `src/core/types.ts` | T002 | T004–T009 只读，不得自行改接口 |
| `src/core/validate.ts` | T002 | T004 可提出接口变更，必须走 ADR |
| `src/core/graph.ts` | T004 | T005/T006 只调用冻结接口 |
| `src/core/indicators.ts` | T005 | T006 不改指标公式 |
| `src/core/availability.ts` | T006 | UI 任务只读 |
| `src/core/analyze.ts` | T006 | UI 任务只读 |
| `src/io/*`、`src/fixtures/*` | T007 | 不改核心数学 |
| `src/ui/DependencyGraph.tsx` | T008 | T009 不改 |
| `src/ui/Timeline.tsx`、`LossMap.tsx` | T009 | T008 不改 |
| `tests/oracle/*` | T003 | 核心构建者不得重写 Oracle |
| `tests/core/*` | T010 | 只增加测试，不绕过断言 |
| `tests/e2e/*` | T011 | 不更改业务代码掩盖失败 |
| `README.md`、`LICENSE`、`docs/*` | T013 | 需与冻结规格一致 |

同一文件不得被两个并行 Agent 同时编辑。每个任务在独立 Git worktree 或独立分支执行，完成后交 Muse 验收；合并由施工/集成 Agent 执行，Muse 不亲自写业务代码。

---

## 4. 接口契约（施工不得擅自改变）

### 4.1 输入核心类型

```ts
type Bar = {
  openAt: number;       // UTC epoch ms
  closeAt: number;      // UTC epoch ms
  availableAt: number;  // UTC epoch ms, >= closeAt
  close: number;
};

type Series = {
  id: string;
  timeframe: string;   // label only; never infer calendar from this
  bars: Bar[];
};

type IndicatorInput =
  | { type: "field"; seriesId: string; field: "close" }
  | { type: "indicator"; nodeId: string };

type IndicatorNode = {
  id: string;
  kind: "SMA" | "EMA" | "RSI_WILDER";
  input: IndicatorInput;
  period: number;
  minHistoryBars?: number;
};

type WarmupInput = {
  schema: "warmupmap.spec/1";
  baseSeriesId: string;
  evaluation: { start: number; end: number };
  series: Series[];
  indicators: IndicatorNode[];
  strategy: {
    requiredIndicators: string[];
    signalTiming: "bar_close";
    executionTiming: "next_bar_open";
  };
};
```

时间单位进入 core 前统一转换为 epoch milliseconds；不得在 core 内混用字符串排序、系统 local time 或 `Date` 默认时区。

### 4.2 核心输出

```ts
type WarmupReport = {
  schema: "warmupmap.report/1";
  inputDigest: string;
  strategyEffectiveAt: number | null;
  firstSignalBar: { index: number; closeAt: number } | null;
  firstExecutableBar: { index: number; openAt: number } | null;
  totalEvaluationBars: number;
  warmupLostBars: number;
  warmupLostRate: number;
  signalEligibleBars: number;
  executableBars: number;
  executionLagBars: number | null;
  indicatorResults: IndicatorResult[];
  warnings: string[];
  status: "READY" | "INSUFFICIENT_HISTORY" | "NO_EXECUTABLE_BAR" | "INVALID_INPUT";
};
```

`IndicatorResult` 至少包括 `id / kind / timeframe / firstDefinedAt / firstUsableAt / firstDefinedIndex / usableIndex / requiredHistoryBars / status`。

---

## 5. 原子任务总表

每个任务都必须在对应模型平台开启全新会话。下表的“工种”是能力角色，不指定模型名称；Muse 只从其已实测免费清单中选择。

| TASK_ID | 工时 | 工种建议 | 输入 | 输出 | 关键验收 |
|---|---:|---|---|---|---|
| P051-T001 | 3h | 环境/工程骨架 | 本计划 | 工程骨架、ENVIRONMENT.md | npm ci、typecheck、build 可运行 |
| P051-T002 | 4h | TypeScript 契约 | PROJECT_BOOK §6–7 | types.ts、validate.ts | schema 与非法输入用例通过 |
| P051-T003 | 5h | 独立数学 Oracle | 固定样本与公式 | oracle、fixtures、真值表 | WM-A/WM-B 手算结果一致 |
| P051-T004 | 4h | 图算法 | T002 | graph.ts | DAG、环、引用、跨周期边正确 |
| P051-T005 | 7h | 数值内核 | T002/T003 | indicators.ts | SMA/EMA/RSI 与 Oracle parity |
| P051-T006 | 6h | 时间语义/分析 | T004/T005 | availability.ts、analyze.ts | no-lookahead、loss 计数准确 |
| P051-T007 | 5h | I/O 工程 | T002/T006 | JSON/CSV、presets、report | 导入/导出 round-trip |
| P051-T008 | 5h | SVG UI | 冻结图数据 API | DependencyGraph.tsx | 节点、边、选中态与状态标识 |
| P051-T009 | 5h | 可视化 UI | T006 输出 | Timeline.tsx、LossMap.tsx | 图上时间点与报告完全一致 |
| P051-T010 | 5h | QA/属性测试 | core + oracle | tests/core | 固定回归与随机种子测试 |
| P051-T011 | 4h | E2E/性能/离线 | UI 完成版 | tests/e2e、日志、截图 | 关键流程、offline、性能门槛 |
| P051-T012 | 4h | 独立审查 | 冻结候选 commit | REVIEW_REPORT.md | 0 P0 / 0 P1，修复项有回归 |
| P051-T013 | 2h | 文档/许可证/构建 | 最终实现 | README、MIT、notices | 干净目录可重建 |
| P051-T014 | 1h | 发布冻结 | 全部证据 | source ZIP、manifest、SHA | 包与 Git commit 一致 |
| **合计** | **60h** |  |  |  | **另留 6h 储备** |

---

## 6. 任务卡执行合同

### P051-T001｜环境与工程骨架（3h）

- **目标：** 探测实际 VM，建立 React/TypeScript/Vite 骨架。
- **输入：** 本计划 §2–3。
- **输出：** `package.json`、lockfile、基础目录、`evidence/environment/ENVIRONMENT.md`。
- **禁止修改：** 不得实现指标算法；不得引入后端、数据库、收费服务。
- **验收命令：** `npm ci`、`npm run typecheck`、`npm run build`。
- **证据：** 原始环境输出、版本、命令退出码、Git commit。
- **完成定义：** 三条命令在真实 VM 成功，依赖版本锁定。
- **失败回退：** 回退至最后一个可安装的稳定组合；若 Node 24 不可用，记录 ADR 并使用已有兼容版本，不购买新工具。

### P051-T002｜Schema、类型与校验（4h）

- **目标：** 冻结 `warmupmap.spec/1`、核心 TypeScript 类型和输入验证。
- **输入：** PROJECT_BOOK §6–7、计划 §4。
- **输出：** `types.ts`、`validate.ts`、schema fixtures。
- **禁止修改：** 不实现指标公式、时间对齐或 UI。
- **验收：** 合法 JSON 通过；重复 ID、缺失引用、无时区时间、时间倒置、重叠 bars、无效 period、跨周期指标边均给出可定位错误。
- **证据：** 测试日志、schema 样本、错误路径清单。
- **完成定义：** 类型与输入边界被独立审查后冻结。
- **失败回退：** 只允许修正 schema/validator；所有接口变更写 ADR 并通知下游任务。

### P051-T003｜独立数学 Oracle 与固定样本（5h）

- **目标：** 独立实现 SMA、SMA-seeded EMA、RSI-Wilder 的参考计算，并生成 WM-A 至 WM-F 真值。
- **输入：** PROJECT_BOOK §6、§8。
- **输出：** `tests/oracle/`、固定合成 fixtures、`evidence/tests/ORACLE_EXPECTED.md`。
- **禁止修改：** 不得复制 T005 生产实现；不得使用生产函数生成期望值。
- **验收：** WM-A `1299 / 3380 / 38.43%`；WM-B `warmupLostBars=0`；链式 `SMA20→SMA10` 首次定义为第 29 根输入 bar；延迟 availableAt 必须推迟信号时间。
- **证据：** Oracle 源码、固定输入、手算推导、输出 JSON。
- **完成定义：** 至少 20 个固定断言全部可由 Oracle 独立产生。
- **失败回退：** 先核对 PROJECT_BOOK 公式；不得为了让生产实现通过而修改 Oracle 真值。

### P051-T004｜依赖 DAG（4h）

- **目标：** 实现图校验、拓扑排序、同周期链检查。
- **输入：** T002 类型。
- **输出：** `graph.ts`。
- **禁止修改：** 不实现数值指标或 UI。
- **验收：** 有效 DAG 顺序稳定；环、缺失节点、重复 ID、跨周期指标边拒绝；随机 DAG 测试通过。
- **证据：** graph 单测、失败样本、复杂度说明。
- **完成定义：** `topologicalSort` 和图校验对固定及随机样本通过。
- **失败回退：** 回退到最后可通过版本；不放宽跨周期链限制。

### P051-T005｜指标计算内核（7h）

- **目标：** 实现 SMA、SMA-seeded EMA、RSI-Wilder 和首次定义索引传播。
- **输入：** T002、T003 Oracle。
- **输出：** `indicators.ts`。
- **禁止修改：** 不实现 Worker/UI、不改 Oracle。
- **验收：** 每个固定序列与 Oracle 逐值比较；空序列、常数序列、缺失输入、负值和 period 边界处理明确。
- **证据：** parity 日志、测试覆盖、指标公式注释。
- **完成定义：** 生产实现与独立 Oracle 在所有固定样本逐项一致。
- **失败回退：** 公式不一致时修生产代码；不得把误差阈值扩大到掩盖索引错误。

### P051-T006｜时间对齐与样本损失（6h）

- **目标：** 计算各节点 firstDefinedAt / firstUsableAt、Strategy Gate 最晚有效时间、首个信号 bar、下一根可执行 bar 和样本损失。
- **输入：** T004、T005。
- **输出：** `availability.ts`、`analyze.ts`。
- **禁止修改：** 不改指标公式、不做自动 resample。
- **验收：** WM-A、WM-B、WM-C、WM-D 全部与 Oracle 一致；任何 `availableAt` 晚于 base bar close 的情况不得提前产生信号；执行 bar 必须晚于信号 bar。
- **证据：** 每个场景的输入、输出、索引、UTC 时间和断言日志。
- **完成定义：** 所有时间边界可解释、可重复、无前视。
- **失败回退：** 停止 UI 集成；先以最小时间序列复现并修正算法。

### P051-T007｜JSON/CSV I/O 与合成预设（5h）

- **目标：** 实现 JSON schema 导入、每周期 CSV 导入、报告导出和 WM-A–WM-F 固定预设。
- **输入：** T002、T006。
- **输出：** `src/io/`、`src/fixtures/`。
- **禁止修改：** 不更改 core 算法，不自动推断 timezone/列含义。
- **验收：** JSON round-trip；CSV 必填列校验；相同输入摘要相同；不支持字段明确报错。
- **证据：** 输入文件、导入报告、导出报告、SHA-256。
- **完成定义：** 用户可以不联网导入、分析和导出。
- **失败回退：** 优先保证 JSON；CSV 若超出工时，可降为单文件/单序列导入，但必须保留在 README 的限制说明中并经 ADR 记录。

### P051-T008｜依赖图 UI（5h）

- **目标：** 将数据源、指标节点和 Strategy Gate 绘制成可交互 SVG DAG。
- **输入：** T004 图数据与 T006 指标状态。
- **输出：** `DependencyGraph.tsx`。
- **禁止修改：** 不计算指标，不更改 core 输出。
- **验收：** 节点和边数量与 DAG 一致；选中节点高亮上下游；状态颜色/文字可读；窄屏不遮挡关键节点。
- **证据：** Playwright 截图、节点选择 E2E。
- **完成定义：** 用户可从 Strategy Gate 追溯到造成延迟的指标分支。
- **失败回退：** 使用稳定的分层 SVG 布局；不引入重量级图编辑器。

### P051-T009｜时间轴与样本损失地图（5h）

- **目标：** 展示指标首次有效/稳定时间、策略信号点、首个执行点和损失 bars。
- **输入：** T006 report。
- **输出：** `Timeline.tsx`、`LossMap.tsx`。
- **禁止修改：** 不重算数据，不把执行延迟计入 warm-up lost bars。
- **验收：** 所有标记时间与 JSON 报告一致；WM-A 显示 1,299 / 3,380 / 38.43%；WM-B 显示 0 lost bars。
- **证据：** 截图、E2E 断言、报告与 UI 对照。
- **完成定义：** 用户能从图上定位首个信号 bar 与第一根可执行 bar。
- **失败回退：** 先保留准确静态图层，再修复动画或美化；不牺牲时间精度。

### P051-T010｜核心单测与属性测试（5h）

- **目标：** 覆盖指标、DAG、时间边界、样本计数、确定性。
- **输入：** 全部 core 模块、Oracle。
- **输出：** `tests/core/`。
- **禁止修改：** 不改业务代码；发现缺陷转为单独 FIX 任务。
- **验收：** 固定测试全通过；至少 500 组固定 seed 的属性测试；同一输入两次输出一致。
- **证据：** 完整 pytest/vitest 日志（以实际项目测试命令为准）、seed、失败样本。
- **完成定义：** 所有 P0 算法路径均有自动回归。
- **失败回退：** 保存最小反例；不得删除失败用例。

### P051-T011｜E2E、离线与性能（4h）

- **目标：** 验证完整用户流程、离线行为和性能目标。
- **输入：** 可运行 UI、T007–T010。
- **输出：** `tests/e2e/`、性能日志、网络请求记录、截图。
- **禁止修改：** 不通过屏蔽错误或降低样本规模伪造性能。
- **验收：** Playwright 覆盖加载 WM-A、切换 WM-B、导入 JSON、查看节点、导出报告；离线检查无外部请求；执行 §2.3 性能基准。
- **证据：** 命令、退出码、浏览器版本、网络日志、30 次计时数据、截图。
- **完成定义：** 核心路径自动化通过，性能结果可复核。
- **失败回退：** 先优化 O(n) 计算和 Worker 通信；若硬件差异导致未达标，报告实际数值，不修改验收记录。

### P051-T012｜独立代码审查与修复验证（4h）

- **目标：** 由不同模型/独立新会话审查核心算法、时间语义、隐私和依赖。
- **输入：** 冻结候选 commit、PROJECT_BOOK、全部测试日志。
- **输出：** `evidence/reviews/INDEPENDENT_REVIEW.md`、修复任务卡（如有）。
- **禁止修改：** 审查者不得直接改代码；不得用构建者自评替代。
- **验收：** 0 P0 / 0 P1；P2 需定位、复现条件和影响说明；修复由新会话执行并重跑回归。
- **证据：** 审查者输入包、报告、修复 commit、复测日志。
- **完成定义：** 所有阻断关闭；非阻断登记。
- **失败回退：** P0/P1 派发独立 FIX 卡；超过 6h 储备或需要扩展范围时暂停并重新裁决，不无限防御。

### P051-T013｜文档、许可证与重建（2h）

- **目标：** 完成 README、MIT、第三方声明和干净环境重建说明。
- **输入：** 最终接口、测试、性能和已知限制。
- **输出：** README、LICENSE、THIRD_PARTY_NOTICES、docs。
- **禁止修改：** 不新增业务功能，不把未测平台写成通过。
- **验收：** 干净目录 `npm ci && npm run typecheck && npm run test && npm run build` 通过；命令与实际 scripts 一致。
- **证据：** 重建日志、许可证清单、README。
- **完成定义：** 新用户仅凭 README 能离线运行合成案例。
- **失败回退：** 修正文档或依赖声明；不增加外部运行依赖。

### P051-T014｜冻结、哈希与交付（1h）

- **目标：** 冻结 commit、生成源码包、manifest、SHA256 和证据索引。
- **输入：** T001–T013 全部交付。
- **输出：** `source-release.zip`、`SOURCE_MANIFEST.csv`、`SHA256SUMS.txt`、`REVIEW_INDEX.md`、`TEST_EVIDENCE_INDEX.md`。
- **禁止修改：** 冻结后不得改业务文件；任何改动必须新建修复任务并重新冻结。
- **验收：** 解压包逐文件清单与 Git commit 对应；SHA256 校验全通过；关键日志和截图可读取。
- **证据：** commit、zip 字节数、SHA256、文件数、manifest、验证命令。
- **完成定义：** 发布包可复建，源码和证据版本一致。
- **失败回退：** 冻结失败则不发布，返回具体文件差异修复；不得覆盖旧冻结包。

---

## 7. 第一周动手步骤（按天执行）

### Day 1：环境、骨架与契约（约 6h）

1. T001 探测 OS、Node/npm、CPU、内存、浏览器、Git 和工作区。
2. 建仓库、锁依赖、建立目录，执行 `npm ci/typecheck/build`。
3. T002 冻结 schema、类型、时间字段和输入错误结构。
4. 当日交付 `ENVIRONMENT.md`、`types.ts`、`validate.ts`、commit。

**Day 1 门槛：** 环境可重建、类型契约无歧义。未通过不得写指标代码。

### Day 2：独立 Oracle 与依赖图（约 7h）

1. 独立会话编写 T003 Oracle 和 WM-A–WM-F 固定样本。
2. 手算 WM-A：3,380 根 base bars；首个信号 bar 前 1,299 根；损失率 38.43%。
3. T004 实现拓扑排序、循环检测、跨周期链拒绝。
4. 对比 Oracle 和图验证结果。

**Day 2 门槛：** Oracle 不依赖生产实现；DAG 失败样本能稳定复现。

### Day 3：指标内核（约 7h）

1. T005 实现 SMA、SMA-seeded EMA、RSI-Wilder。
2. 明确首次定义索引传播；实现 `minHistoryBars`。
3. 对固定数据逐值比较 Oracle。
4. 建立常数序列、极短序列、period=1/2、父指标链等边界测试。

**Day 3 门槛：** 数值和索引均与独立 Oracle 一致；不得进入 UI 掩盖公式错误。

### Day 4：可用时间与样本损失（约 7h）

1. T006 计算每个节点 `firstDefinedAt` 和 `firstUsableAt`。
2. Strategy Gate 取所有 required indicators 的最大可用时间。
3. 找到第一根 signal bar 与下一根 executable bar。
4. 验证 delayed `availableAt`、缺失 daily bar、预热历史和评估窗口边界。
5. 输出可独立检查的 JSON report。

**Day 4 门槛：** 无前视；signal 与 execution 不混淆；WM-A/WM-B 真值正确。

### Day 5：I/O 与集成预备（约 6h）

1. T007 完成 JSON 导入、CSV 最小导入、JSON 报告导出。
2. 内置 WM-A–WM-F 合成案例。
3. 用相同输入两次导出，比较报告确定性。
4. 准备 T008/T009 的只读数据接口，不允许 UI 自己重算。

**第一周总门槛：** 核心算法、时间对齐、样本损失、数据契约全部可测。若 S0/S1 的 P0 数学门槛失败，第二周不得转去做图表，应先用剩余储备修复。

---

## 8. 第二周计划

| 天 | 工作 | 预计工时 | 输出 |
|---|---|---:|---|
| Day 6 | T008 依赖图 SVG | 6h | 可交互 DAG |
| Day 7 | T009 时间轴与 Loss Map | 6h | 有效起点与样本损失视图 |
| Day 8 | T010 核心回归、T011 E2E/性能 | 6h | 自动化日志与截图 |
| Day 9 | T012 独立审查、必要修复 | 6h | 审查报告、修复证据 |
| Day 10 | T013 文档、T014 冻结、证据归档 | 6h | 发布候选包与审查索引 |

按任务实际依赖执行；表中日程是容量安排，不允许为了赶日期跳过阶段门槛。总工时上限仍为 66h。

---

## 9. 测试与独立 Oracle 策略

### 9.1 数学测试组

| 编号 | 场景 | 预期 |
|---|---|---|
| MATH-01 | SMA(N) 完整窗口 | 第 N 个有效输入首次定义 |
| MATH-02 | EMA(N) SMA seed | 第 N 个有效输入首次定义 |
| MATH-03 | RSI-Wilder(N) | N 个价格变化后首次定义，即 N+1 个价格 |
| MATH-04 | SMA20 → SMA10 链 | 第 29 根原始输入首次定义 |
| MATH-05 | `minHistoryBars=400` + EMA100 | firstDefined 与 firstUsable 分开；usable 在第 400 根输入 |
| MATH-06 | 多个 required indicators | Strategy Gate 使用最晚 firstUsableAt |
| MATH-07 | 同输入重复运行 | 报告确定性一致 |

### 9.2 时间与样本测试组

| 编号 | 场景 | 预期 |
|---|---|---|
| TIME-01 | 日线 availableAt = closeAt | 只在该时点及之后可见 |
| TIME-02 | 日线 availableAt 延迟 15 分钟 | 首个信号 bar 推迟到下一根满足 closeAt 的 base bar |
| TIME-03 | 信号 bar close 与下一 bar open 相接 | 执行 bar 为下一 bar，不是信号 bar |
| TIME-04 | 评估窗口前已有足够预热历史 | warmup lost bars = 0 |
| TIME-05 | 历史不足 | `INSUFFICIENT_HISTORY`，不编造时间 |
| LOSS-01 | WM-A | 1,299 / 3,380 / 38.43% |
| LOSS-02 | WM-B | 0 lost bars |
| LOSS-03 | 第一根信号 bar 在评估窗口之前 | 评估窗口 warmup loss = 0 |
| LOSS-04 | 无下一根执行 bar | `NO_EXECUTABLE_BAR` 或窗口内 0 executable bars |

### 9.3 结构与安全测试

- 环、重复 ID、缺失引用、跨周期指标链、无时区时间戳、重复时间、时间倒置、重叠 bars。
- 超限输入、NaN/Infinity、非数字 close、period 超范围。
- 导入内容不作为指令执行；不允许导入文件触发网络请求。
- 检查源码中无遥测端点、第三方脚本 CDN、localStorage/IndexedDB 用户数据写入。
- `npm audit` 结果记录；高危运行时依赖不得无说明进入发布。

### 9.4 性能测试

参考规模：50k base bars、10k informative bars、32 indicator nodes。至少 30 次运行，前 3 次预热；报告 p50、p95、max。目标 p95 ≤ 2s。实际 CPU、内存、Node、浏览器版本必须与日志一起保存。

---

## 10. 风险分级与处置

| 风险 | 级别 | 处理 |
|---|---|---|
| 将高周期 bar close 提前用于低周期信号 | P0 | `availableAt` + signal/next-open 分离；必须有回归 |
| 指标链 lookback 索引差一根 | P0 | 独立 Oracle、固定边界样本 |
| 把 first-defined 当成 stable | P1 | `minHistoryBars` 单独字段与双时间展示 |
| Strategy Gate 实际分支语义不同 | P1（范围限制） | v1 明确只支持用户声明的 AND required set |
| 交易所 DST/节假日和 resample 规则 | P2（v1 不支持） | 输入显式 UTC bars；不推断日历 |
| UI 动画或布局细节 | P2 | 不影响时间结果即可延期 |
| Windows 未实跑 | 非阻断但必须披露 | 只报告真实测试平台 |

不做无止境防御工程。只修复会影响核心时间语义、指标计算、样本统计、隐私和真实运行的缺陷。低概率美化问题登记为 P2，不得阻塞所有交付。

---

## 11. 模型工种分配与交接规则

Muse 根据自己已测试可用的免费模型平台分配，不在本计划中指定或臆造模型名称。

| 工种 | 工作 |
|---|---|
| 工程骨架/契约 | T001–T002 |
| 独立数学 Oracle | T003（与 T005 构建者分离） |
| 核心算法 | T004–T006 |
| I/O | T007 |
| SVG/UI | T008–T009 |
| QA | T010–T011 |
| 独立代码审查 | T012（优先不同模型、全新会话） |
| 文档与发布 | T013–T014 |

每张任务卡都必须在新会话执行，交接只依赖明确任务包、代码 commit、接口契约和上一步文件，不依赖旧聊天隐式记忆。

### 11.1 任务交接格式

```text
TASK_ID:
PROJECT_ID: P051
BASE_COMMIT:
GOAL:
INPUT_FILES:
OUTPUT_PATHS:
OWNED_FILES:
FORBIDDEN_FILES:
INTERFACE_CONTRACT:
ACCEPTANCE_COMMANDS:
EXPECTED_EVIDENCE:
DONE_DEFINITION:
FAILURE_FALLBACK:
```

施工 Agent 交付：

- 修改文件清单；
- 新增文件清单；
- base commit 与新 commit；
- 实际运行命令和完整 stdout/stderr；
- 退出码；
- 测试结果；
- 已知限制；
- 未完成事项；
- SHA-256。

Muse 逐项核对后才允许合并。构建者不得审查自己同一任务的最终代码；独立审查者使用全新会话。

---

## 12. 发布交付结构

```text
P051-warmupmap/
├── 01_project_book/
│   ├── PROJECT_BOOK.md
│   └── PROJECT_BOOK.docx
├── 02_implementation_plan/
│   ├── IMPLEMENTATION_PLAN.md
│   └── IMPLEMENTATION_PLAN.docx
├── 03_source/
│   ├── source-release.zip
│   ├── SOURCE_MANIFEST.csv
│   ├── SHA256SUMS.txt
│   └── commit.txt
├── 04_tests/
│   ├── unit-tests.log
│   ├── oracle-parity.log
│   ├── e2e.log
│   ├── offline-network.log
│   └── performance.json
├── 05_reviews/
│   ├── INDEPENDENT_REVIEW.md
│   └── FIX_LOG.md
├── 06_evidence/
│   ├── screenshots/
│   ├── environment/
│   ├── REVIEW_INDEX.md
│   └── TEST_EVIDENCE_INDEX.md
└── 07_release/
    ├── README.md
    ├── LICENSE
    └── RELEASE_MANIFEST.json
```

发布包必须包含完整源代码、依赖声明和 lockfile、重建指南、测试日志、截图、源码清单、SHA-256、Git commit 和第三方许可。不得只交 ZIP 而缺少可读源码审查包。

### 12.1 审查包

- `REVIEW_INDEX.md` 列出全部第一方源文件、相对路径、SHA-256、所属模块和是否已提供全文。
- `REVIEW_PACK_01.md`、`REVIEW_PACK_02.md` 等按模块分批提供纯文本源码。
- 每个包写明源 commit、包含文件数、逐文件哈希和总哈希。
- `TEST_EVIDENCE_INDEX.md` 列出每项测试的命令、退出码、日志路径、被测 commit 和证据 SHA。

### 12.2 发布前清单

- [ ] 四份规格实体归档且章节一致。
- [ ] `npm ci` 在干净工作区成功。
- [ ] typecheck、unit、Oracle、build、E2E 全部通过。
- [ ] WM-A/WM-B 真值复核。
- [ ] no-lookahead 和 next-bar-open 回归通过。
- [ ] 离线网络检查通过。
- [ ] 性能报告真实生成。
- [ ] MIT、第三方依赖许可证和 notices 完整。
- [ ] 无密钥、个人数据或遥测代码。
- [ ] 源码包、Git commit、manifest、SHA256 一致。
- [ ] 所有 P0/P1 关闭；P2 登记。
- [ ] Muse 集成审查完成。
- [ ] Google Drive 文件和证据可读取。
- [ ] 本立项对话 GPT 独立终审给出 `FINAL_VERDICT: PASS`。

---

## 13. 最终独立验收合同

Muse 完成施工后，在本项目立项对话提交：

1. P051 项目文件夹链接。
2. 四份规格文件与 DOCX 实际内容核对结果。
3. `REVIEW_INDEX.md`、所有源码审查包、`SOURCE_MANIFEST.csv`。
4. 实际测试、运行、E2E、离线和性能证据。
5. Git commit、source ZIP SHA-256、文件数和字节数。
6. 独立审查报告与修复历史。
7. 发布目录和许可证资料。

最终裁决只接受：

```text
FINAL_VERDICT: PASS | FAIL | EVIDENCE_INCOMPLETE
PROJECT_ID: P051
RELEASE_SHA256_OR_COMMIT: ...
COVERAGE: 已核实文件 X / 应核实文件 Y
BLOCKERS: ...
NON_BLOCKING: ...
ACCEPTANCE_EVIDENCE: ...
REQUIRED_NEXT_ACTIONS: ...
```

缺少关键源码或真实运行证据时为 `EVIDENCE_INCOMPLETE`；核心算法、时间语义或隐私存在缺陷时为 `FAIL`；只有核心要求和证据全部满足才为 `PASS`。Muse 自评不能替代终审。最终 PASS 前不得宣称项目已完成或发送产品完成通知。

---

**计划冻结声明：** 本计划是 P051 1.0.0 的施工契约。任何超出 66 小时、增加运行时服务、扩大指标集合、改变时间语义或引入交易所日历的需求，必须先写 ADR 并修订 PROJECT_BOOK 与 IMPLEMENTATION_PLAN，不得由施工 Agent 临时扩张。
