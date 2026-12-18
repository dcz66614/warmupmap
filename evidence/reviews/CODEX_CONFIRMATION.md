# P051 WarmupMap — Codex 确认复审报告（冻结候选）

- 审查对象：冻结候选 `source_commit 79d0569c3620d53fa1312bfab9722877ca0263c5`，HEAD `672c5e4`（freeze sidecar），`release/source-release.zip` sha256 `08e83f0ee8ba6db652eabde8387e35233ceebaa9174465b6073de17f4f6e26a4`（153 文件，双打包一致）。协调员与 Codex 均独立核对三者一致（zip 153 条目与 source_commit 树逐字节一致，sha256 与 manifest 一致）。
- 审查方式：Codex（第二账号 `CODEX_HOME=~/.codex-acct2`，`gpt-6.2-sol`，reasoning high）两轮独立复审——轮 1 全量复扫（按 PROJECT_BOOK §6/§7/§9.3/§11、ADR-002/003、INPUT_CONTRACT 逐条核对），轮 2 定向复核（轮 1 发现裁决 + R4 修复验证 + 对抗形状内存抽查）。协调员对每条 P0/P1 亲自复现后登记（本地行为测试脚本 `evidence/reviews/codex-confirm-repro.ts`、`codex-confirm-repro2.ts`、`codex-confirm-repro3.ts`）；分级以协调员复现与裁决为准，Codex 原始输出存交接目录 `handoffs/P051-CODEX-CONFIRM/raw/`。
- 轮次裁定轨迹：轮 1 Codex `VERDICT: P0=2 P1=2 P2=3 P3=1`（F1–F8）；轮 2 Codex `VERDICT: P0=0 P1=5 P2=1 P3=4`（F1 降 P3、F2 降 P1、F4 驳回、F5/F7 降 P3，新增 N1–N3 三项 P1）。协调员裁决与轮 2 仅一处不同：N1（EMA 次正规下溢）由 P1 降 P3，理由见 §3。

## 0. 门禁复跑（协调员亲自复跑，exit 码）

| 门禁 | 结果 |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm run test` | exit 0，380/380（15 文件；PARITY groups=326 comparisons=79317 maxAbsErr=7.105e-15） |
| `npm run memory:gate` | exit 0，7/7 PASS（512MiB 上限；含 holey-chain 结构化拒绝，逐形状 sig/lost/estimate/legality 断言） |

Codex 两轮亦独立复跑 typecheck 与 380 测试全过；轮 1 实测 §9.3 p95 大档 952ms（≤2000）、中档 140ms（≤500）。

## 1. P1 发现（协调员复现确认，4 项）

**[P1] F2 RSI Wilder 平均量下溢，合法输入值错误（§6.2、§7.2）。** 1,101 根 1 分钟 bar、closes `[100,101,101,…]`、`RSI_WILDER(2)`：协调员复现 RSI 在 index 1075 为 100、1076 起变 50（avgGain 每步减半，下溢至 0 后 C-RSI-CONST 的 50 约定误触发）；RSI(5) 变体（初始 RS=3、RSI=75）平尾 6,000 步后同样衰减至 50（比值在下溢前已先被次正规精度侵蚀，轮 2 实测 index 3306 处 74.987739、双平均量仍非零）。精确算术下两例恒为 100 / 75。种子侧同类：`[0, Number.MIN_VALUE, Number.MIN_VALUE]` 的 RSI(2) 种子增益 `MIN/2` 舍入为 0，直接返回 50 而非 100。Oracle 以同一双精度递推实现，parity 对此盲视（与 ADR-001 前缀最大值的 Oracle 共谋同类）。报告面无影响（值恒有限，defined/usable/gate 不变，协调员复现报告 READY、signal=2），但 §7.2 公开 API `computeIndicator` 在校验合法输入上返回与 §6.2 公式相差 50 点的值，且 §11「指标数学与独立 Oracle 逐项一致」的独立性在此失效。锚点：`indicators.ts` `computeRSI`/`rsiFromAverages`、`tests/oracle/oracle.ts`。修复方向：自初始化起对 gain/loss 做 2 的幂缩放（以最大变化量定标，新增变化同尺度入账），下溢前保比值；种子平均同样定标。仅在下溢后重缩放无法恢复已侵蚀的比值。

**[P1] F3 摘要瞬时内存使合法输入在门禁堆上限下 abort（§7.2、§7.3、工作集预算；R4-3 升级）。** 两条协调员复现路径：① 2 根 bar + `SMA(1)` + 64MiB timeframe 标签（JSON 约 64MiB < 128MiB 导入上限，`validateInput` 接受）：`--max-old-space-size=512` 下 V8 堆耗尽 abort（exit 134），默认堆完成 READY。② 合法最大工作量经产品 Worker 路径：500,000 bars 三序列（200k+150k+150k）+ 3 指标，直接 `analyzeWarmup` 在 512MiB 下 READY（sig=19），`executeAnalysis`（inputToRaw → validateInput → analyzeWarmup，raw/parsed/规范串/字节数组多份并存）在同一上限下 abort 134，默认堆完成。机制：`analyze.ts:167` 在工作集预算检查（:207）之前计算摘要；`report.ts` `utf8Bytes` 把规范串逐字节 push 进 JS `number[]`（64MiB 标签 ≈ 512MB 数组），估算器（624 字节）不覆盖摘要瞬时。INPUT_CONTRACT「Analysis memory is bounded structurally, not by heap size」对校验合法输入不成立。R4-3 当时以 500k-bar 形状在 512MiB 下通过而定 P3；标签形状与 Worker 路径两条新证据使升级为 P1 成立。轮 2 抽查：8/16/32MiB 标签在上限下完成，64MiB abort。修复方向：SHA-256 流式化（分块规范序列化 + 分块 UTF-8 编码，不物化整串与字节数组；拒绝报告同样需要摘要，流式化是实质修复）；Worker 路径减少整表拷贝并存；校验侧给 id/timeframe 标签设长度上限（契约变更，须显式声明）可同时 bound 摘要与导出（见 N2）。

**[P1] N2 合法 READY 报告 JSON 导出失败（§7.2、§7.3）。** 2 根 bar、200 个 `SMA(1)` 节点、共享 3MiB timeframe 标签：校验合法、分析 READY，协调员复现 `exportReport` 抛 `RangeError: Invalid string length`（标签在 200 行 indicatorResults 中重复，字符串内容约 600MiB，超 V8 单串上限；默认堆下即失败，非上限问题）。UI 导出走同一 `exportReport`（`App.tsx:330`）。与 F3 同根（标签长度无界 × 重复展开），摘要流式化修不好此项。修复方向：校验侧标签/ID 长度上限（契约边界，与 F3 共用）为主；或导出改分块写出（但 `exportReport -> string` 契约本身受单串上限约束，600MiB 内容无单串表示，标签上限是必要修复）。

**[P1] N3 release 门禁 item 11 在 P1 未关闭时 PASS（§12.2 门禁定义）。** `verify_release.mjs` item 11「所有 P0/P1 关闭；P2 登记」的谓词只核 R4 报告含 `VERDICT: P0=0 P1=0`、R4 修复源码标记、mutation 日志、KNOWN_LIMITATIONS 存在——协调员逐项核对候选上全部成立，故 item 11 PASS，而 F2/F3/N2 三项 P1 在候选上可复现。§12.2 清单要求的是当前关闭状态，门禁核的是 R4 历史状态，定义与规格要求不等（与 P030/P031「门禁测窄了定义」同类）。修复方向：item 11 读取最新一轮复审裁定（如本报告 VERDICT 行）并在 P1>0 时 FAIL；R4 标记检查保留为修复在场证据。

## 2. P2 发现（1 项）

**[P2] F6 程序化时间戳越界抛未结构化 RangeError（§7.2、INPUT_CONTRACT）。** 协调员复现：`executeAnalysis` 传入 `evaluation.start = 9000000000000000`（超出 JS Date 范围 ±8.64e15）抛 `RangeError: Invalid time value`。机制：`json.ts` `isoFromMs` 以 `getUTCFullYear()` 判年，越界时年份为 NaN、双比较均不触发，落到 `toISOString()` 抛 RangeError 而非 `IsoOutOfRangeError`，`executeAnalysis` 只捕获后者。轮 2 确认 evaluation.end 与 bar 三个时间字段同类，`exportReport` 对含越界时间的报告同样抛；直接 `analyzeWarmup` 只做数值比较不抛。原始 JSON 路径安全（validate 以 `YEAR_OUT_OF_RANGE` 拒绝，协调员复现）。附带小项：程序化小数 epoch 经 Worker 往返被 `toISOString` 静默截断而直接分析保留，摘要与导出时间不一致。修复方向：`isoFromMs` 先判 `Number.isNaN(year)` 或 `|ms| > 8640000000000000`；小数 epoch 在程序化边界显式拒绝或统一截断并声明。

## 3. P3 发现（5 项）

**[P3] F1 SMA 滑动和残差（轮 1 P0 → 降级）。** closes `[1e15, 0.3, 1e-25, 0, 1e-25]`、`SMA(2)` mh=4、bar0 延迟至 10:00Z：协调员复现 index 3 内核值 0 vs 窗口精确均值 `5e-26`，bar0 close 改 0 后恢复 `5e-26`（值层面对窗外 bar 的依赖属实）。降级依据：① 全部报告字段在该扰动下逐项不变（READY、gate 04:00Z、sig=3、exec=4、lost=3、firstDefinedAt/firstUsableAt 不变；轮 2 链式 SMA→RSI(1)→EMA(1) 探针同样不变）；② 误差 `5e-26` 远在 INPUT_CONTRACT 数字注记明文登记的历史尺度界内（约 0.5ulp@历史尺度，本例界 0.0625；注记含 2.7e11 ulp 窗口尺度的同类实测例）；③ 残差不能翻转有限性——校验域内每层输出有界（SMA 和 <1e19、EMA 凸组合、RSI ∈[0,100]），轮 2 给出归纳界证，报告字段由有限性与索引决定。残留问题仅两处：`indicators.ts:213` 注释「Bars outside the window therefore contribute exactly nothing…restores the pair bit-for-bit」与实际 ddAdd 重归一化舍入不符（注记才是正确表述，注释须改）；§6.2 窗口局部性在值层面以登记界内的残差形式偏离。可选修复：尺度骤降时重建窗口和（fresh-window DD），或维持登记界并改注释。

**[P3] N1 EMA(3) 次正规常数丢失（轮 2 P1 → 协调员降级）。** 5 个 `Number.MIN_VALUE` closes：协调员复现 EMA(3) 返回 `[null,null,MIN,0,0]`（`alpha*v` 与 `(1-alpha)*ema` 各自舍入为 0），精确值恒为 MIN；稳定式 `ema += alpha*(v-ema)` 保 MIN。降级依据：绝对误差 5e-324（1 个次正规 ulp），报告不变（READY、sig=2），parity 混合容差不可见；与 F2 的区别在误差量级——F2 是指标自身尺度上 50 点的错误，本项是双精度绝对下限处的 1 ulp。修复随 F2 一并做（EMA 改稳定递推式，顺带消除种子外每步的双乘舍入）。

**[P3] F5 ADR-002 未记录 period-1 精修（文档）。** 协调员复现：EMA(1)/RSI(1) mh=4 + bar0 迟到 → sig=3、lost=3（depStart 不回溯 bar0，FIX-T012-R N3 精修）；EMA(2) 对照 → NO_EXECUTABLE_BAR、lost=6（全前缀）。行为与 ORACLE_EXPECTED C-AVAIL-WINDOWMAX 的 N3 记录一致，ADR-002 正文仍写 EMA/RSI 无条件全前缀。修 ADR-002 补 N3 注记即可。

**[P3] F7 verify item 10 标题与实现范围不一致（门禁）。** item 10 实现为 T013 时点的 git 侧一致性（干净工作树 + 发布文件已跟踪），detail 明文声明 zip/manifest 由 T014 生成；冻结绑定本身经协调员与 Codex 独立核对成立（zip sha 与 manifest 一致、153 条目与 source_commit 逐字节一致）。残留缺口：冻结后重跑 verify 不复核 zip↔manifest。建议 item 10 在 release/ 存在时增加 zip sha256 与 manifest 比对分支。

**[P3] F8 运行时 run-cap 警告文案自相矛盾 + 计数过保守。** 协调员以 SMA2 链（200 节点 × 20,000 bars、绑定 mh、洞密集 closes）复现：估算 248.5MiB < 256MiB 预算，警告却称估算「exceeds」预算，实际拒绝原因是累计 runs 2,072,178 > cap 2,071,806。结构化拒绝本身成立（512MiB 下完整 INVALID_INPUT 报告，轮 2 以 245 节点形状复现同类）。cap 按累计创建 runs（full+stable+effective 三对象）计数，轮 2 实测同形状关 cap 后约 70MiB 堆完成——拒绝了预算内可完成的程序化形状；校验合法输入 runs ≤ 64+3×256，永不触 cap。修文案分支（cap 路径单独措辞）；计数改保留量口径可选。

**驳回项 F4（轮 1 P1）**：verify item 5 谓词只断言报告层预设真值（WM-D 推迟、next-bar-open、F 态），不声称值层窗口独立性；F1 无报告影响，故不构成假绿。协调员与轮 2 一致驳回，不计数。

## 4. R4 修复验证（轮 2 + 协调员复现一致）

- **R4-1 估算器包络定价 + 运行时 cap：FIXED。** 协调员复现：closes 全 1e15 时 intervalBytes=节点数×512（平价）；单个 close 升至 `1e15×1.0000000001` 即翻为最坏定价（8 节点 × ceil(1000/2)×128 + 根 runs = 576,000，与公式逐项相等）；holey-chain 估算 3,320,994,304 字节 → 结构化 `WORKING_SET_TOO_LARGE`；合法二叉树 255 节点估算 101,924,864 字节 < 预算。轮 2 补充：双根序列边界、负值/Infinity/NaN 均取最坏定价；合法图估算保守上界 <130MiB（frontier 论证），合法输入永不触运行时 cap。F8 的文案/保守性问题不影响「结构化拒绝代替堆 abort」保证本身。
- **R4-2 SMA 环长：FIXED。** 协调员复现 period ∈ {2^32, 2^32+1, 1e12, Infinity, NaN, 7, 5, 1} 全部不抛、语义不变（SMA3 = [null,null,20,30,40]）；EMA/RSI 同 period 全函数；程序化 `analyzeWarmup` period=2^32 返回结构化报告。
- **R4-3 摘要瞬时：OPEN**（即 F3，升级 P1，见 §1）。
- **R4-4 memory_gate 断言：FIXED。** 门禁逐形状断言 sig/lost/estimate/peak/legality（协调员复跑 7/7 PASS，含 holey-chain 拒绝断言）；轮 2 重放七形状输出过 shipped 断言全过，mutation 变体如设计 FAIL。
- **R4-5 DD 界措辞：FIXED。** INPUT_CONTRACT 已按历史尺度表述，F1 实测与注记一致；残留仅 indicators.ts:213 注释过强（计入 F1 P3）。

## 5. 对抗形状内存抽查汇总（512MiB 上限）

合法形状全部完成：二叉树 255 节点×200k（估算 97.2MiB）、500k 三序列全根/单根（20.0/11.8MiB）、宽共享父 256×200k（24.0MiB）、门禁六形状（12–30MiB）。洞密集程序化形状全部结构化拒绝：holey-chain/wide 预检拒绝（估算约 3.17GiB）、运行时 cap 链（估算 248MiB）运行时拒绝。abort 仅出现在摘要/Worker 路径（F3 两条复现）与导出路径（N2，默认堆亦失败）——工作集预算的覆盖面之外。

## 6. 裁定汇总

四轮内部复审（R1–R4）把报告层语义（§6 可用性/消费窗口/稳定传播、§7.3 报告字段、WM 真值、确定性）与校验域内内存结构修到了 P0/P1=0，本轮 Codex 确认在报告层未发现新问题（轮 1 §6.5/§11 的 FAIL 判定经复现归结为 F1 值层残差，报告不变）。但确认复审在 R4 未覆盖的面上找到 4 项 P1：RSI 下溢的值错误（Oracle 共谋盲视）、摘要瞬时的堆 abort（合法最大工作量经 Worker 路径亦 abort）、合法报告导出失败、item 11 门禁定义假绿。P0=0（无合法输入报告真值错误、无 lookahead 报告影响），P1=4 未关闭——**冻结候选尚不满足 §12.2「所有 P0/P1 关闭」，不应以当前冻结进入 GPT 终审**。

建议修复轮（FIX-T015）范围：① RSI 定标重缩放 + EMA 稳定递推式 + 对应 Oracle 独立化（Oracle 改定标实现或精确有理参照，并加下溢回归样本）；② SHA-256 流式化 + Worker 路径拷贝削减；③ 校验侧 id/timeframe 长度上限（显式契约变更，同步 INPUT_CONTRACT 与导入上限说明）；④ item 11 接最新裁定、item 10 冻结后比对分支；⑤ F6 NaN 年份守卫；⑥ F1 注释、F5 ADR 注记、F8 文案。修复后重跑全门禁 + 本确认复审的全部复现脚本，再重新冻结（新 source_commit/zip）后送 GPT 终审。

VERDICT: P0=0 P1=4 P2=1 P3=5
