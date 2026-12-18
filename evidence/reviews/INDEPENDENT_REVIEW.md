# P051 WarmupMap — T012 独立审查报告

- 审查对象：冻结候选 `fb73b7a`（main），基线 `npm run test` 295/295（审查员亲自复跑，2026-12-14 21:30 GMT，11 文件 295 通过，19.62s）。
- 审查员：独立新会话，未参与任何施工（原定 Codex 路线因周额度耗尽、minimax-m4 路线因 429 硬停，按计划 §6 T012「不同模型/独立新会话」改道本会话；审查要求不变）。
- 规格锚点：`PROJECT_BOOK.md` 1.0.0（§6/§8/§11 为主）、`IMPLEMENTATION_PLAN.md`（§4/§9/§12.2）、`docs/ADR/ADR-001-availableat-prefix-max.md`、`docs/INPUT_CONTRACT.md`。审查简报：`handoffs/P051-T012/raw/prompt_round1.md`（核心算法与时间语义）、`prompt_round2.md`（I/O、UI、Worker、隐私与发布边界）。
- 方法：逐条锚定规格章节号核对**门禁定义本身是否等于规格要求**（不只重跑门禁）；核心数值独立复算（WM-A 手算见 §3）；每条 P0/P1/P2 发现均附最小 local behavioral test script 并实际运行（脚本 `evidence/reviews/t012-repro.ts`，esbuild 打包后 node 运行，35 项检查全过——其中 FINDING 项为「复现成功」断言）；亲自复跑 `npm run test`（295/295）、`node scripts/benchmark.mjs`（两档 PASS）、`npm run build` + Playwright offline 两测（2 passed）。
- 审查员只审查、不改代码。已复现的 P1 与 P2 代码缺陷的 FIX 任务卡见交接目录 `handoffs/P051-T012/FIX_CARDS.md`。

## 1. 发现登记

### [P1] 前缀 max 可用性对纯 SMA 链过度推迟：ADR-001「值在 k 处消费 0..k 根根 bar」对 SMA 不成立

- 规格锚点：PROJECT_BOOK §6.2（SMA(N) = 最近 N 个有效输入的算术平均，要求完整窗口——有限窗口，非全前缀）、§6.5 步骤 3（`firstUsableAt` = usable bar 的 `availableAt`）、§11（不得使用 `availableAt` 之后才可见的数据；延迟可用必须推迟信号）。三条合读的唯一一致语义是「`firstUsableAt` = 该值实际消费的 bar 的 `availableAt` 最大值」：§6.5 字面读法（只看 usable bar）在非单调 `availableAt` 下会前视（违反 §11），前缀 max 则对 SMA 越过窗口多算了未消费的早期 bar。
- 位置：`src/core/availability.ts:135-144`（`prefixMaxAt` + `firstUsableAt = prefixMaxAt(root, usableIndex)`）；`docs/ADR/ADR-001-availableat-prefix-max.md` Decision 节（「An indicator value at root index k consumes root bars 0..k」——对 EMA/RSI-Wilder 成立（递归消费全前缀），对 SMA 及纯 SMA 链不成立：SMA(N) 在 k 处只消费 k-N+1..k，SMA 链消费 k-Σ(N_i-1)..k）。
- 复现（local behavioral test，`t012-repro.ts` R3，实际运行输出）：

```text
SMA5/minHist11/late-bar0: {"firstDefinedAt":"2026-01-15T10:00:00.000Z","firstUsableAt":"2026-01-15T10:00:00.000Z","usableIndex":10,"gate":"2026-01-15T10:00:00.000Z","lost":40,"status":"NO_EXECUTABLE_BAR"}
  bar10.availableAt = 2026-01-05T15:00:00.000Z  bar0.availableAt = 2026-01-15T10:00:00.000Z
  SMA5 value at idx10 uses closes[6..10] = 106,107,108,109,110 mean 108
```

  输入：40 根 30m bar，bar0 的 `availableAt` 晚 10 天（迟到修正），其余 `availableAt = closeAt`；SMA5 + `minHistoryBars=11` → `usableIndex=10`。该值只消费 bar6..10，全部在 2026-01-05T15:00 前可见。按消费窗口语义：`firstUsableAt = 2026-01-05T15:00`，信号 bar 10，lost=10，status=READY。生产输出：`firstUsableAt` 被 bar0 拖到 2026-01-15，信号不存在，lost=40/40，status=NO_EXECUTABLE_BAR。同一输入下 EMA5 的前缀 max 结果正确（EMA 消费 0..10），审查员已对照确认。对照方向亦验证：迟到 bar 落在窗口内（bar8 晚 2 天）时生产正确推迟到 bar8 的 `availableAt`——无前视方向无误，错在「窗口外迟到 bar 不应推迟」这一侧。
- 影响：非单调 `availableAt`（合法输入，`validateInput` 只要求逐 bar `availableAt >= closeAt`）+ 纯 SMA 链 + `minHistoryBars` 大于公式要求时，`firstUsableAt`、`T_effective`、信号/执行 bar 与样本损失全部偏晚，极端情形把 READY 误报为 NO_EXECUTABLE_BAR。`firstDefinedAt` 不受影响（首次定义处消费窗口恒为 0..k，前缀 max 精确）；单调 `availableAt` 输入（全部 WM-A..WM-F）不受影响，WM 真值不变。
- 门禁盲区（本发现同时是门禁定义问题）：独立 Oracle 与生产共享同一约定 C-AVAIL-PREFIXMAX（`tests/oracle/oracle.ts:241-244` 直接扫描 0..k 前缀），属性测试断言的也是前缀 max 不变量本身——parity 门禁按构造无法发现此偏差。ADR-001 的「gate 随 minHistoryBars 单调」论证不是规格要求：§6.3 只定义 `usableIndex` 公式，窗口语义下增大 `minHistoryBars` 使窗口滑过迟到 bar、可用时间变早，与 §6.3/§6.5/§11 均不冲突。
- 期望修复方向（详见 FIX 卡 FIX-T012-1）：可用性改为消费窗口 max——为每个节点计算值在 k 处的消费起始根索引（SMA：窗口左端递归上溯；EMA/RSI-Wilder：0），`firstDefinedAt/firstUsableAt = max(availableAt[consumedStart..k])`；同步修订 ADR-001 与 Oracle 约定，并补窗口外迟到 bar 的回归用例。

### [P2] `validateInput` 把 0000–0099 年的时间戳解析成 1900–1999 年

- 规格锚点：PROJECT_BOOK §6.1（所有时间戳统一解析为毫秒整数）、§7.1（带时区 ISO-8601）；计划 §4.1（时间进入 core 前统一转 epoch ms）。
- 位置：`src/core/validate.ts:107`（`Date.UTC(year, ...)`——ECMAScript 规定 year 0..99 映射为 1900+year）。
- 复现（`t012-repro.ts` R5，实际运行输出）：

```text
YEAR0099: {"ok":true,"openAtMs":915148800000,"asIso":"1999-01-01T00:00:00.000Z"}
0099 correct ms: -59042995200000 production gave 915148800000 (1999)   # 独立 Python datetime 复算
```

  输入 `openAt: "0099-01-01T00:00:00Z"` 校验通过，但毫秒值是 1999 年的。
- 影响：年份 <0100 的合法 ISO-8601 输入得到错误 epoch ms（与现代日期的相对顺序被翻转，可导致错误的重叠/顺序判定与报告时间；导出回写会把年份改成 19xx）。现实行情数据年份为 19xx–20xx，概率低，但属确定性正确性缺陷。修复：`Date.UTC` 后 `setUTCFullYear` 校正，或用 civil-from-days 算术（FIX 卡 FIX-T012-2）。

### [P2] 链式节点的 `requiredHistoryBars` 只报节点自身公式要求，不报根序列实际所需 bar 数

- 规格锚点：PROJECT_BOOK §6.3（`minHistoryBars` = 最小**本周期**历史 bar 数，`usableIndex` 在根序列坐标上取 max）、§7.3（报告字段 `requiredHistoryBars`）。
- 位置：`src/core/availability.ts:148-151`（`Math.max(formulaRequired, minHistoryBars)`，节点自身口径）；`src/core/types.ts:137` 注释同口径。
- 复现（`t012-repro.ts` R4，实际运行输出）：

```text
CHAIN: [{"id":"sma20","req":20,"fd":19,"usable":19},{"id":"sma10of20","req":10,"fd":28,"usable":28}]
```

  SMA10(SMA20) 报告 `requiredHistoryBars=10`，而根序列实际需要 29 根（`usableIndex+1`）才可用。
- 影响：报告与 UI 详情把链式节点的历史需求低报为自身公式值（如 10），用户按此准备数据会差 19 根；`usableIndex`/`firstDefinedIndex` 字段在场可交叉推出真值，故为 P2 非 P1。Oracle 约定 C-REQHIST 记录了现口径，但 §6.3 的「本周期历史」与 `usableIndex` 的根坐标公式支持根口径。修复：`requiredHistoryBars = max(链式根需求, minHistoryBars)`，即定义时等于 `usableIndex+1`（未定义时用闭式链需求）（FIX 卡 FIX-T012-3）。

### [P2] `verify_release.mjs` 的检查范围远窄于计划 §12.2 发布前清单

- 规格锚点：IMPLEMENTATION_PLAN §12.2（14 项发布前清单）、§2.3（固定门禁顺序含 `verify:release`）。
- 位置：`scripts/verify_release.mjs:8-71`——只查 30 个文件存在 + 8 个 script 名与 §2.3 一致；不查 §12.2 的哈希/manifest 一致、无密钥与遥测、WM 真值、离线、性能、P0/P1 关闭等任何一项。
- 复现：读脚本全文即得（无行为脚本必要）；运行输出自述 `verify_release: structure OK`，措辞未冒充发布就绪。
- 影响：`npm run verify:release` 通过只证明结构存在，若 T014 误以此为发布门禁会漏检。脚本头注释已声明「T001 minimal version，后续任务扩展」，T013/T014 计划内扩展——登记为 P2 是为确保 T014 关门前扩展落地（FIX 卡 FIX-T012-4，非阻断 T013 开工）。

### [P2] 导入文件在解析前无大小守卫，超限拒绝发生在全量读入/解析之后

- 规格锚点：IMPLEMENTATION_PLAN §9.3（超限输入须拒绝）、PROJECT_BOOK §11 输入正确性。
- 位置：`src/ui/DataPanel.tsx:153`（`await file.text()` 无 `file.size` 预检）→ `src/io/json.ts:89` `JSON.parse` 全量解析后才进 `validateInput` 的 LIMITS；CSV 路径 `src/io/csv.ts` `physicalLines` 同样先全量切分。
- 复现：代码路径核对（LIMITS 在 `validate.ts:26-33`，检查点在解析之后）；未构造 GB 级文件实测，标 **UNCONFIRMED（行为）/ 代码路径已确认**。
- 影响：超大文件会先把标签页拖入长时间解析/内存峰值，之后才得到 LIMIT_EXCEEDED。本地单用户导入自身文件，影响限于自伤式卡顿，P2。修复：读文件前按 `maxTotalBars` 推导的字节上限做 `file.size` 预检（FIX 卡 FIX-T012-5）。

### [P3] `THIRD_PARTY_NOTICES.md` 依赖清单不全

- 规格锚点：PROJECT_BOOK §10（依赖必须记录许可证；打包前生成 notices）。
- 位置：`THIRD_PARTY_NOTICES.md` dev 清单漏 `@types/node`、`@vitest/coverage-v8`（`package.json` devDependencies 有此二者）；运行时清单只列直接依赖 react/react-dom，未列随 react-dom 打包进 dist 的传递依赖 scheduler（MIT）。
- 影响：清单与 lockfile 不逐项对应；文件自述 T013 发布时复核。P3，T013 关门前补全（FIX 卡 FIX-T012-6）。

### [P3] benchmark 报告注记误标计时区间（数值本身真实）

- 规格锚点：PROJECT_BOOK §9.3（性能报告须给出中位数/p95/最大值与硬件/运行时版本）。
- 位置：`scripts/benchmark-core.ts` 中 `genStart` 在 `buildWorkload` 之后才赋值，note 文案「input generation excluded from timing (workload built once, X ms total incl. runs)」的 X 并不含生成时间（生成确实在计时外，结论无误，文案自相矛盾）。
- 影响：仅注记措辞；原始 30 次 wall/CPU 计时与 p50/p95/max 经审查员复跑核实真实（见 §3）。P3，随手修正。

### [P3] 性能门禁只测 `analyzeWarmup`，出货管线另含一次往返再校验（实测仍在目标内）

- 规格锚点：PROJECT_BOOK §9.3（「核心分析 p95」——门禁口径与规格字面一致）、FR-12（50k p95 ≤ 2s，不含文件选择时间）。
- 位置：`src/worker/protocol.ts:103`（`executeAnalysis` 先 `inputToRaw -> validateInput` 再 `analyzeWarmup`）；`scripts/benchmark-core.ts` 只计时 `analyzeWarmup`。
- 复现（`t012-repro.ts` R10，50k 工作量 10 次）：`analyzeWarmup p50=868.7ms max=933.0ms`；`executeAnalysis p50=858.0ms max=1310.9ms`——再校验开销在噪声量级，管线总时仍远低于 2s。
- 影响：无当前风险；登记为 P3 观察，T013 性能报告可补一档管线计时使 FR-12 口径闭环。

## 2. 已核实正确清单（锚点行号）

核心算法与时间语义（简报轮 1 a–j）：

- a. 首次定义/稳定启动分离（§6.3）：`availability.ts:155-161` `usableIndex = max(firstDefinedIndex, minHistoryBars-1)`，未声明时等于首次定义；`stabilityPolicy` 双值在 `availability.ts:168-171`；`validate.ts:300-304` 拒绝 `minHistoryBars` 小于公式要求。复现 R2/R9 通过。
- b. 前缀 max vs §6.5/§11：无前视方向正确（窗口内迟到 bar 正确推迟，R3 对照）；窗口外过度推迟为 P1-1。单调输入下与 §6.5 字面规则等价（ADR 证明成立，审查员复核无误）。
- c. WM-A 真值：独立手算与生产一致，见 §3；非补偿误差（信号/执行/损失三量分别核对）。
- d. 无前视：信号判定只比 `closeAt >= T_effective`（`analyze.ts:231`），`T_effective` 取各必需指标 `firstUsableAt` 的 max（`analyze.ts:227-229`，AND 取最晚 §6.5 ✓）；可用性不早于任一被消费 bar 的 `availableAt`（前缀 max 保证，P1-1 是过度推迟而非提前）。
- e. next-bar-open（§6.6）：`analyze.ts:231` B_signal 首个 `closeAt >= T_eff`；`analyze.ts:258` B_exec 首个 `openAt >= B_signal.closeAt`（全序列搜索）；信号在末 bar 时 NO_EXECUTABLE_BAR（R9 实测 lost=10/eligible=1）；执行延迟 `execIndex-signalIndex` 单独报告不计入损失（`analyze.ts:285`）。
- f. 样本损失（§6.7）：N_eval 按 `openAt ∈ [start,end)`（`analyze.ts:100-104`），N_lost 按 `closeAt < B_signal.closeAt`（`analyze.ts:254`），`signalEligible = N_eval - N_lost`（`:255`），`executableBars` 按 `openAt >= B_exec.openAt`（`:273`）；窗口边界实测（R9：[open5,open10) 共 5 根，信号在窗口前 → lost=0）。无信号时 lost=N_eval 为文档化约定 C-LOSS-NOSIGNAL，与 §6.7 连续延拓一致。
- g. 跨周期边拒绝（§6.4/§7.1）：`validate.ts:368-370` 声明 timeframe 与派生不一致 → CROSS_TIMEFRAME_EDGE；`graph.ts:318-336` 图层独立复检声明一致 + 父子根序列/周期一致；单输入模型下未声明边同周期由构造保证，表达得出的跨周期边（声明不符）两层都拒。R6 实测通过。
- h. 输入边界：LIMITS（`validate.ts:26-33`）与 INPUT_CONTRACT 逐项一致（64 series/200k 每序列/500k 总/256 指标/period≤10000/minHist≤200000），超限拒绝不截断（`:186-191`）；时区强制（TIME_RE + MISSING_TIMEZONE）、日历算术校验拒 Feb 30、重叠/不递增/重复 openAt、`availableAt<closeAt`、NaN/Infinity close 全部实测拒绝（R6）。年份 <0100 缺陷为 P2-1。
- i. 指标首次定义（§6.2）：SMA/EMA `p+N-1`、RSI `p+N`（`indicators.ts:134-140` 闭式 + `:155-161` 扫描真值，`availability.ts:145` 用扫描值）；EMA SMA-seed（`indicators.ts:199-205`）；RSI Wilder 平滑与 C-RSI-CONST（`:231-254`）；链式 SMA20→SMA10 首定义索引 28、RSI14(SMA20)=33（R2 实测）；NaN/非有限输入在 kernel 层按无效跳过、校验层先行拒绝。
- j. 报告 schema（§7.3）：`json.ts:186-232` 导出字段齐全（inputDigest/baseSeriesId/evaluation/indicatorResults 全字段/strategyEffectiveAt/双 bar/四计数/rate 原始分数/warnings/status），时间转 UTC ISO、索引 0 基、百分比只在展示层（`LossMap.tsx:143`）；UI 传 input 导出（`App.tsx:324`）故 baseSeriesId/evaluation 非 null。digest：canonical 固定键序 + 纯 TS SHA-256（`report.ts:187-227`），确定性与时区拼写不变性实测（R7）；测试套件另以 FIPS 向量与 node:crypto 钉死。

I/O、UI、Worker、隐私与发布边界（简报轮 2 a–h）：

- a. 解析：CSV 严格数字正则拒 NaN/Infinity/hex/千分位（`csv.ts:101`、`:191-195`），未知/重复/缺列报错，未知列不静默丢弃；时间只走 validate 一条规则，空 `available_at` = 省略默认 closeAt（§6.1）；probe 校验复用 validate 全部语义并把错误映射回行号（`csv.ts:299-336`）。JSON：`JSON.parse` 失败结构化 INVALID_JSON，schema 错误原样透传（`json.ts:86-105`），未知字段全层拒绝（`validate.ts` checkFields）。大小守卫缺失为 P2-4。
- b. Worker 回退一致性：Worker 与主线程共用 `executeAnalysis`（`protocol.ts:97-108`，`warmup.worker.ts:36` 与 `App.tsx:178` 同一函数）；requestId 序号守卫防陈旧结果（`App.tsx:150,160,212`），取消走 terminate + 序号递增（`:284-296`），Worker 出错自动回退重跑同一 pending 且 UI 标注回退（`:223-238,412-417`）。R8 实测两路报告逐字一致（含非单调输入）。
- c. UI 数字与报告：Timeline/LossMap/DependencyGraph 全部数字取自 report 对象（`Timeline.tsx:97-168`、`LossMap.tsx:39-42,189-194`、`DependencyGraph.tsx:247,531-539`），无 UI 重算指标；LossMap 三段由 report 四计数拼装且段序与阈值单调性一致；百分比 `toFixed(2)` 只格式化 `report.warmupLostRate`。节点状态映射覆盖 §4.2 四态（`DependencyGraph.tsx:123-138` NOT_DEFINED/STABLE/blocked 标记）。报告仅当 `analysis.input === input` 时展示，无陈旧数字（`App.tsx:147-148`）。
- d. 隐私（§10）：src 全文 grep 无 localStorage/sessionStorage/IndexedDB/fetch/XHR/WebSocket/sendBeacon/cookie/外部 URL（审查员亲自 grep，零命中）；spec-matrix 源码扫描门禁同口径（`tests/core/spec-matrix.test.ts:367-429`）；dist 运行时由 offline E2E 门禁覆盖（`offline.spec.ts:60-65` `expect(external).toEqual([])`，审查员复跑 2 passed）；dist 中仅 w3.org 命名空间与 react.dev 错误文案字符串，非网络请求。离线证据 `evidence/offline-network.log` 与复跑一致（4 请求全同源）。
- e. 预设：WM-A..WM-F 九个变体与 §8 场景对应（`presets.ts`），与 Oracle fixture 同源生成（`synthetic.ts`），io 测试断言报告等于 Oracle 真值表；预设为工厂深克隆，用户数据与 fixture 不混淆（`presets.ts:36-38`）。WM-B lost=0、WM-E 链 28 审查员实测。
- f. 依赖与许可：运行时依赖仅 react/react-dom（MIT），`package.json` 与 lockfile 冻结；notices 不全为 P3-1。npm audit/OSV 证据在 `evidence/tests/`。
- g. 错误呈现：校验错误以 code/path/message 原样进 UI 错误区（`App.tsx:160-167` finishWithErrors；E2E「rejects an invalid JSON file with itemized errors」覆盖）；无效输入不产生貌似合理的报告（worker 返回 errors 而非 report；`analyzeWarmup` 图失败返回 INVALID_INPUT 且 indicatorResults 为空，`analyze.ts:135-155`）。
- h. verify_release vs §12.2：窄于清单，为 P2-3（已登记扩展要求）。

门禁定义核对（P030/P031 教训项）：

- Oracle parity：Oracle 独立实现（仅 import 类型，`oracle.ts:63`），但可用性约定与生产共享 ADR-001 前缀 max——这是 P1-1 的盲区来源，已登记。
- 属性测试：600+150+150 组固定 seed，断言前缀 max 不变量与 gate 单调性——断言的是 ADR 语义本身，对 §6.5+§11 合读口径不构成独立证据（随 P1-1 修复同步改断言为窗口不变量）。
- 离线门禁：真实断言外部请求为空集，非仅记录 ✓。
- 性能门禁：30 次计时 + 3 次预热、nearest-rank p95、wall/CPU 双报、原始计时全量落盘 ✓（口径观察 P3-3）。
- 发布门禁：P2-3。

## 3. 独立复算记录

WM-A（§8.1）手算（独立 Python 推导，不调用生产代码）：260 session × 13 = 3,380 根 base bar；日线 SMA100 在第 100 根日线（session 索引 99）收盘 16:00 首次有效；B_signal = 首个 `closeAt >= 16:00` 的 base bar = session 99 末根，索引 99×13+12 = 1,299；N_lost = 信号 bar 之前全部评估 bar = 1,299；1,299/3,380 = 38.4319…% → 38.43%；B_exec = 索引 1,300（session 100 首根），lag=1 不计入损失。生产 `analyzeWarmup(buildWmA())` 输出 total=3380、lost=1299、rate=0.3843195266272189、signal=1299、exec=1300、lag=1、T_eff=2026-05-22T16:00:00Z——逐项一致（R1）。WM-D15 手算：日线 16:15 可用 → 信号移至 session 100 首根（索引 1300，lost=1300），与预设说明一致。WM-B 生产 lost=0 ✓。

性能复跑（审查员亲自 `node scripts/benchmark.mjs`）：large-50k wall p50=586.40ms p95=1384.46ms max=1779.37ms、CPU p95=716.62ms（目标 p95≤2000 PASS）；medium-10k wall p95=107.56ms、CPU p95=121.17ms（目标 ≤500 PASS）。与 `evidence/performance.json`（wall p95 1120.43/CPU p95 696.69）量级一致，wall/CPU 双报真实，原始 30 次计时在证据 JSON 中可复核。

E2E 抽跑：`npm run build` 成功；`npx playwright test tests/e2e/offline.spec.ts` 2 passed（network audit + offline compute/export）。

## 4. 规格锚定核对表

| 规格 | 要求 | 实现 | 裁定 |
|---|---|---|---|
| §6.2 | SMA/EMA 首定义 p+N-1，RSI p+N，EMA SMA-seed | indicators.ts:134-140,199-205,231-254 | ✓ |
| §6.3 | usableIndex=max(firstDefined, minHist-1)；双时间分离；minHist 小于公式要求校验失败 | availability.ts:155-171；validate.ts:300-304 | ✓（requiredHistoryBars 口径 P2-2） |
| §6.4 | DAG 拓扑、环/缺失/跨周期边拒绝、Gate≥1 | graph.ts 全文；validate.ts:368-370 | ✓ |
| §6.5 | T_eff=max(firstUsableAt) AND | analyze.ts:227-229 | ✓（firstUsableAt 定义 P1-1） |
| §6.5+§11 | 不使用 availableAt 之后才可见的数据 | 前缀 max（availability.ts:135-144） | 无前视 ✓；过度推迟 P1-1 |
| §6.6 | B_signal: closeAt>=T_eff；B_exec: openAt>=signal.closeAt | analyze.ts:231,258 | ✓ |
| §6.7 | N_eval 按 openAt 窗口；N_lost 按 closeAt<signal.closeAt；执行延迟不计入 | analyze.ts:100-104,254-255,273,285 | ✓ |
| §7.1 | spec/1 schema、带时区时间、availableAt 默认 closeAt | validate.ts 全文 | ✓（年份 P2-1） |
| §7.3 | report/1 全字段、UTC ISO、rate 原始分数 | json.ts:186-232 | ✓ |
| §8.1 | WM-A 1299/3380/38.43% | 独立手算 + 生产一致 | ✓ |
| §8.2 | WM-B lost=0；WM-C 取最晚；WM-D 延迟推迟；WM-E 链 28；WM-F 负例 | presets + 测试 + 实测 | ✓ |
| §10 | 无遥测/无持久化/无外部请求；MIT + notices | grep 零命中；offline E2E；LICENSE | ✓（notices P3-1） |
| §11 | 确定性、离线、UI E2E、性能如实报告 | digest 实测；offline 2 passed；benchmark 复跑 PASS | ✓（门禁观察 P3-3） |
| 计划 §4 | 接口契约 types/输出形状 | types.ts 与 §4.1/§4.2 逐项对应 | ✓ |
| 计划 §9 | MATH/TIME/LOSS 测试组 + ≥500 属性组 + Oracle parity | oracle.test/wm-scenarios/property（900 组） | ✓（parity 盲区随 P1-1） |
| 计划 §12.2 | 发布前 14 项清单 | verify_release 只查结构 | P2-3（T013/T014 扩展） |

VERDICT: P0=0 P1=1 P2=4 P3=3
