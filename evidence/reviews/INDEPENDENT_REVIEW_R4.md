# P051 WarmupMap — T012-R3 独立复审报告（N8 关闭核查 + 新代码回归复扫）

- 审查对象：`b25c60b`（`P051-FIX-T012-R2: interval valid-sets, DFS release scheduling and automated memory gate`），基线 `46d66ed`。
- 审查方式：独立新会话复审员，未参与施工。N8 结论不接受施工员自报：六形状经自动化门禁亲自复跑，另自创宽共享父、双链交错、二叉树、二叉树 mh、500k 合法包络、洞密集六类新形状在堆上限下实测；区间算术、DFS 调度、流式内核均以独立蛮力/旧版 worktree 逐字段对照。规格锚点：`PROJECT_BOOK.md` §6/§7/§9.3/§11、`IMPLEMENTATION_PLAN.md` §12.2、`docs/INPUT_CONTRACT.md`、R3 报告 `evidence/reviews/INDEPENDENT_REVIEW_R3.md`。
- 本轮探针（均落 `evidence/reviews/`）：`t012r3-oldnew.ts`（新旧双 worktree 字节级对照）、`t012r3-interval.ts`（2,221 项）、`t012r3-kernels.ts`、`t012r3-schedule.ts`、`t012r3-memory.ts`（堆上限形状）、`t012r3-p3.ts`（31 项）、`t012r3-gatelegal.ts`。门禁强度以 /tmp 沙箱变异测试核查（不触碰仓库脚本）。

## 0. 门禁复跑（亲自复跑，exit 码）

| 门禁 | 结果 |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm run test` | exit 0，370/370（14 文件；PARITY groups=326 comparisons=79317 maxAbsErr=7.105e-15，与修复前逐位一致） |
| `npm run build` | exit 0 |
| `npm run test:e2e` | exit 0，22/22 |
| `npm run verify:release` | exit 0，structure OK（31 files, 9 scripts；仍为结构检查，已知 P2） |
| `npm run memory:gate` | exit 0，6/6 PASS（512MiB 上限，retained heapUsed 27–29MiB） |
| `node scripts/benchmark.mjs`（§9.3） | exit 0，large p95=764.11ms（≤2000 PASS），medium p95=185.70ms（≤500 PASS） |

R3 探针重跑：`t012r2-probes` 127/127 PASS；`t012r2-exact` exit 0；`t012r2-sweep` 36 pass / 2 fail（H1/H12，与旧版 `46d66ed` worktree 逐项相同，均为已登记 P3 残留，非回归）；R3 内存脚本 `t012r2-memory.ts` layered/chain256mh 在 512MiB 下 exit 0 READY（sig 15000/25599）。

## 1. N8 关闭结论：CLOSED（校验域内结构性关闭）

R3 的两个根因均已结构性消除，亲自复现如下。

**根因① 分层拓扑层边界保留 — 已消除。** `computeSchedule` 为释放感知 DFS 前序（子按 subtree frontier 升序、最大者最后，父在最后子计算时释放）；`graph.ordered`/layers 未动（`graph.ts` 不在 b25c60b 变更内，DependencyGraph 仍消费 layers/ordered）。200 个随机森林核查（`t012r3-schedule.ts`）：调度为排列、父先于子、确定性、子树连续块、子块按 (need,size,声明序) 升序、根按声明序，全部成立。layered 形状估算峰值 3 个活数组（R3 时层边界 128 份工作条目）。

**根因② depStart 闭包链保留索引数组 — 已消除。** 有效集改 `ValidRuns` 区间表，depStart 改紧凑描述符（kind/period/parentId/双变体 runs）迭代行走，描述符不引用值数组；effective 序列改掩码起点 + 区间交（`intersectRunsFrom`），子以零拷贝 `maskedInputView` 消费，掩码副本消失。源码核对：`DepDescriptor` 仅含区间数据，`WorkingNode` 在最后子计算后删除。

**六形状 + 新形状实测（512MiB 上限，`t012r3-memory.ts`，合法性经真实 validate 边界核实）：**

| 形状（200k bars × 256 节点） | 结果 | 估算 | peak 数组 |
|---|---|---|---|
| 门禁六形状 leaves256/chain256/chain256mh/layered/comb/shared | 6/6 READY exit 0，heapUsed 27–29MiB | 12–30MiB | 1–4 |
| wide255（1 父 SMA10000 mh15000 + 255 子叶） | READY sig15000 | 24MiB | 3 |
| wide127（1 父 + 127 子 + 128 孙） | READY sig15002 | 36MiB | 5 |
| dual128（两条 128 链交错声明、双尾必需） | READY sig12799 | 30MiB | 4 |
| binary255mh（满二叉树、逐节点绑定 mh） | READY sig7999，heapTotal 192MiB | 97MiB | 15 |
| legal500k（500k bars 三序列二叉树 255 节点） | READY sig6999，heapTotal 246MiB | 81MiB | 11 |

全部校验合法形状在 512MiB 下完成，无一 OOM。合法最大估算经对抗搜索定界：满二叉树 256 节点/200k bars 估算 97.2MiB 为最高（预算 256MiB，余量 2.63×）；500 个随机合法森林最大 78.9MiB；多序列 500k 包络形状 81–91MiB。无校验合法输入可触及预算，预算误拒合法输入的风险不存在。超预算程序化形状（2047 节点二叉树/400k bars，估算 268.4MiB）以 `INVALID_INPUT` + `WORKING_SET_TOO_LARGE` 结构化拒绝（警告含估算字节与预算，`indicatorResults=[]`，与图失败 INVALID_INPUT 形状一致）。

**估算器保守性（校验域内成立）。** 独立活数组模拟与 `estimateWorkingSetBytes` 在 200 森林上逐项相等（peak 数组/字节、series 定价、interval 定价）。实测堆布局（Node 24，200k 元素）：`(number|null)[]` 全双精度 24.1B/元素、半空 16.0B/元素、packed doubles 与段树 8.0B/元素、单 run 描述符 352B/节点——32B/元素定价有 33% 余量，8B 定价精确，512B/节点覆盖单 run 描述符。binary255mh 上限步进：cap192 通过、cap128 OOM（基线输入保留约 50MiB + 活数组实测约 72MiB + GC 余量，与 97MiB 估算自洽）；cap512 下 heapTotal 180–246MiB，余量充足。瞬时数组复核：稳定计算时 full+stable 双数组已计入（指示器输入节点按 2 计，复用时保守多计）；SMA 环形缓冲 ≤10000 packed doubles（80KB）、段树构建的 availableAt 临时映射（n×8B）均在 32B 定价余量内。两处估算器盲区见 R4-1/R4-3（均在校验域外或峰值构成层面）。

## 2. 语义等价性（新旧对照）

**旧版逐字节一致。** `t012r3-oldnew.ts` 在新旧两 worktree 输出 `cmp` 逐字节相同（379,149 字节）：200 个随机图（半数洞密集程序化、声明序打乱）的完整报告（全部指标字段、Gate、警告、信号/执行/损失）+ `graph.ordered`/layers 指纹 + 168 组内核 float64 位哈希 + 宽共享父（32 子+孙）共享 vs 复制父图等价。报告 `graph.ordered` 契约不变，必需集/Gate 结果与旧拓扑序实现逐项相同。

**区间算术 vs 蛮力（`t012r3-interval.ts`，2,221 项全过）。** 独立蛮力实现（物化 validIndices、递归 depStart、线性窗口最大、掩码副本、§6.5–6.7 Gate 直算）与生产实现对照：200 个洞密集程序化案例（52 个含「已定义但 INSUFFICIENT」、87 个含 usable 跳洞）+ 200 个合法案例，逐节点逐字段 + Gate 全等。`validRunsOf` 500 例 fuzz（重构、prefix、段合并、空段、段首段尾）全过。手算边界全过：candidate 落洞内前进、usable 恰在段首、SMA 窗口跨洞、RSI(1) 前一有效跨洞、EMA 种子跨洞、洞尾 INSUFFICIENT、洞全覆盖、单段在尾、depStart 恰落段首（迟到 bar 在 fdi 窗内/usable 窗外）。

**洞可达性（校验域内不可达，证明 + 实测）。** |close|≤1e15、period≤10000 ⇒ SMA 和 ≤1e19 有限（DD 状态有界、重建路径不可达）；EMA 为凸组合、|值|≤1e15+ulp；RSI 变化 ≤2e15、输出 ∈[0,100] 有限；链式归纳每节点输入有界 ⇒ 内核输出恒为单段定义后缀。实测：120 条随机合法极端链（±1e15/1e-12 混合）full/stable 输出 runs≤1 且段尾=n−1；SMA/EMA/RSI(10000) over 200k 交替 ±1e15 均为单段后缀。洞只能来自绕过 validate 的程序化输入（内核防御路径），见 R4-1。

**流式内核浮点顺序（逐位不变）。** 新旧位哈希全等（见上）；独立物化参考实现（有效子序列数组、fresh-window DD、物化种子/变化）与流式内核 5 池×8 试×7 period×3 内核共 420,000 值逐位相等。DD 界未扩大：32,400 极端混合窗口与 BigInt 精确有理对照，逐位精确率 78.3%（R3 为 77.6%），最大绝对误差 0.125（=1ulp@8.6e14，与 R3 相同），历史尺度内 ≤0.5ulp；窗口外扰动影响实测 0。EMA 种子 ≤1ulp 精确；链式 SMA 与参考逐位相等。parity maxAbsErr 7.105e-15 与修复前逐位一致。DD 界措辞一处不精确见 R4-5。

## 3. P3 批次核查（逐项落地）

- **R3-P3-6 BOM JSON — FIXED。** `parseInputJson` 与 CSV 声明 JSON 均剥离 U+FEFF；BOM 输入与 plain 深相等，BOM+空白可解析，双 BOM 结构化 `INVALID_JSON`（探针 6 项全过）。
- **R3-P3-4 编辑器 select — FIXED。** node 选项以 `draft.key` 为 React key（同 id 草稿不再重复 key）；输入指向已删/未列草稿时渲染带真实值的 disabled 占位选项（「不存在/已删除」），显示与草稿状态一致，提交仍报可读 `MISSING_REFERENCE`。源码断言 + E2E CRUD 通过。
- **R3-P3-3 fda>fua 标注 — FIXED（呈现）。** `buildTimelineLayout` 产出 `definedAfterUsable`（迟到 bar0 手算例 true、单调例 false，探针实测）；Timeline 渲染 ADR-002 解释注记（testid `timeline-defined-after-usable-note`），defined 标记 tooltip 改述消费窗口最大值口径。报告语义按 ADR-002 不变（H12 手算例已钉入回归测试）。
- **R3-P3-5 时间严格性 — DOCUMENTED 且行为与文档一致。** 实测：小数秒 1–3 位接受、4 位 `INVALID_TIME`；偏移 +14:59/+14:00 接受、+15:00/+14:60 `INVALID_TIME`。INPUT_CONTRACT 逐字记录。
- **R3-P3-1 DD 界 — DOCUMENTED**（INPUT_CONTRACT Numeric note；措辞精度见 R4-5）。**R3-P3-2 扩展年份、R3-P3-7 程序化重建复杂度 — REGISTERED** 于 KNOWN_LIMITATIONS，核查在册。

## 4. 新发现（R4）

**[P2] R4-1 估算器区间定价不覆盖程序化洞密集输入，预算结构化拒绝保证有缺口。** `intervalBytes` 按 512B/节点定价，前提是校验域内单 run（估算器注释已自述）。程序化洞密集输入（close 越 1e15 界、validate 拒绝）下每节点 valid-runs 可达约 50,000 段，实测 24.5B/段 × 每节点保留 2 个 runs 对象 ≈2.4MB/节点：holey-chain（256 节点 SMA2 链、[1.7e308,1.7e308,1,1] 图案）在 512MiB 下 OOM abort（exit 134，无报告），而估算仅 30MiB（interval 128KiB）；768MiB 才通过（heapAfterNoGc 683MiB）。holey-wide 512MiB 勉强通过（heapAfterNoGc 477MiB）、384MiB OOM。预算「以结构化拒绝代替堆 abort」的保证（INPUT_CONTRACT Working-set budget 节）对这一类程序化输入不成立。分级依据：校验合法输入经 §2 证明无洞、UI/Worker 路径经 `executeAnalysis` 重校验（period/close 界均在校验内），§9.3/§11 验收面不受影响，故非 P1；但 `analyzeWarmup` 的程序化契约（availability 头注「Programmatic callers bypassing validation still get coherent results」）与预算文档承诺被打破。修复方向：估算器先判输入是否在校验包络内（|close| 界、period 界、计数界均可由输入直接核），包络外按最坏 runs（≤n/2 段 × 24B × 节点数）定价或直接结构化拒绝；或在计算中对总 runs 设上限并结构化中止。锚点：§7.2/§9.3；`availability.ts` `estimateWorkingSetBytes`/`INTERVAL_BYTES_PER_NODE`。复现：`t012r3-memory.ts holey-chain`（512MiB exit 134，768MiB exit 0）。

**[P2] R4-2 SMA 环形缓冲在 period ≥2^32 时抛 RangeError，破坏核心全函数契约。** `computeSMA` 的 `new Array(period)` 在 period≥4294967296 时抛 `RangeError: Invalid array length`；旧版物化内核返回全 null。`analyzeWarmup` 对程序化 period=2^32 输入直接抛错（探针实测），违反 indicators 头注「this module never throws」与 analyze 头注「never a throw」契约。EMA/RSI 同 period 保持全函数。分级依据：validate 将 period 上限 10000（`LIMIT_EXCEEDED`），Worker 重校验，合法面不可达；但 §7.2 核心 API 的程序化契约被打破，且为本轮引入的回归。修复一行：环长取 `Math.min(period, view.length)`（period>length 时 slot=j<length，语义不变）。锚点：§7.2；`indicators.ts` `computeSMA`。复现：`t012r3-kernels.ts huge-period 4294967296`（新 exit 3 RangeError，旧 exit 0 全 null）；`t012r3-p3.ts` analyzeWarmup 同例。

**[P3] R4-3 摘要瞬时内存不在估算内且预算检查在摘要之后。** `analyzeWarmup` 先算 `computeInputDigest`（规范字符串 + `utf8Bytes` 的 number[] + 双 Uint8Array，500k bars 时瞬时约 250MB）再做预算检查。合法最大 500k bars 实测：digest500k（3 指标，估算 29MiB）最小通过上限 ∈(320,384]MiB，legal500k ∈(320,448]MiB；512MiB 判据下通过（heapTotal 125–246MiB），但总峰值由输入保留（约 60MiB）+ 摘要瞬时主导，256MiB 预算数字不约束总峰值。`report.ts` 本轮未动，属既有行为非回归。修复方向：SHA-256 流式化（分块规范序列化，不物化整串与字节数组）；预算拒绝路径仍需摘要作报告标识，流式化是实质修复。锚点：§7.3/§9.3；`report.ts` `utf8Bytes`/`canonicalInputJson`、`analyze.ts` 顺序。

**[P3] R4-4 memory_gate 两处假绿。** 沙箱变异测试（9 变体）：门禁正确 FAIL 于 exit≠0、heapUsed>256、status 非 READY、无 JSON、shared 不等、abort、JSON 仅在 stderr；但变体 A（sig/lost 全错、READY+低堆）与变体 G（estimateMiB=9999、peakArrays=999）均 PASS——门禁不断言各形状期望 sig/lost（9999/25599/15000/63873 等已知常数），也不断言估算 ≤预算或估算与实测一致性。估算器回归（如区间定价错误）在不 OOM 时不会被门禁发现。门禁六形状本身经真实 validate 核实全合法（`t012r3-gatelegal.ts`），但门禁不自证合法性。修复方向：逐形状断言 sig/lost 常数 + `estimateMiB<=256`；合法性可由探针内 validate 一次。锚点：§9.3/§11 门禁定义；`scripts/memory_gate.mjs`。

**[P3] R4-5 INPUT_CONTRACT DD 界措辞不精确。** Numeric note 称滑动值与精确均值之差「at most about 1 ulp at the window's own magnitude scale」。实测反例：窗口尺度 6.3e-13（历史尺度 1.8e15）时绝对误差 2.7e-17，为窗口自身尺度的 2.7e11 ulp、历史尺度的 0.5 ulp 内——DD 残留由历史大尺度上的 e2 舍入决定，界应述为历史尺度。绝对误差上界（≤0.125@1e15 尺度）与「不能翻转任何报告字段」的结论不变，新旧逐位一致证明界未扩大；仅文档措辞需改。锚点：§6.2/§11；`docs/INPUT_CONTRACT.md` Numeric note。复现：`t012r3-kernels.ts` DD exact check worstWindow。

## 5. 全新复扫覆盖

- **availability 重写区**：`validRunsOf`（NaN/Inf 判无效、-0 有效）、`ordinalOf`/`indexAtOrdinal`（空集/越界守卫）、`firstValidAtOrAfter`（段首/段尾/越尾）、`intersectRunsFrom`（段内切分 prefix 重算）、`depStartAt`（迭代行走、无效 k 兜底不可达路径论证：defined k 必在输入有效集内、逐级保持）、`subtreeNeeds`（逆序保证子先于父）、`computeSchedule`（根序/子序/确定性）、`estimateWorkingSetBytes`（与独立模拟逐项相等）、WorkingNode 释放与 per-series 辅助释放（描述符保留 runs 对象、值数组真释放）。除 R4-1 外无新缺陷。
- **indicators 流式区**：SMA 环槽读写序（先读 outgoing 再覆写）、非有限重建按时序求和、EMA 流式种子 ddAdd 序、RSI 流式变化序，均与物化参考逐位相等；`maskedInputView` 掩码界、无效 period 全 null（NaN/Infinity period 亦然）。除 R4-2 外无新缺陷。
- **analyze 预算区**：拒绝报告字段完整（baseSeriesId/evaluation 非 null、摘要已算）、警告格式与图失败一致、预算比较为严格大于。除 R4-3 顺序问题外无新缺陷。
- **memory_gate 脚本本身**：子进程失败不被吞（exit/status/JSON/heap/shared/abort/超时均 FAIL，变异测试实证）；原始输出逐字打印；bundle 失败 exit 1。假绿两处见 R4-4。`verify_release` 已登记门禁两文件与脚本（31 files/9 scripts），结构级已知 P2 不变。
- **UI/IO 变更区**：BOM 两处、select 占位与 key、Timeline 注记与 tooltip，探针 + E2E 全过；Worker 经 `executeAnalysis` 重校验后才调 `analyzeWarmup`，程序化洞/超大 period 在产品路径不可达（R4-1/R4-2 分级依据）。
- **§9.3/§11**：性能两档 p95 PASS（764/186ms）；WM-A 真值不变（1299/3380/38.43%，parity 与场景套件全绿）；确定性（调度排序键全序、报告声明序）保持。

## 6. 已知未关闭（承 R3，T013 处置）

- `verify_release` 仍为结构检查（P2）：manifest/SHA256 一致性属 T013/T014，本轮仅登记内存门禁。
- `THIRD_PARTY_NOTICES` 仍缺 `@types/node`/`@vitest/coverage-v8`/`scheduler`（P3，grep 0 命中）。
- benchmark FR-12 措辞与证据新鲜度（P3）：`evidence/performance.json`/`PERFORMANCE_REPORT.md` 仍为修复前（22:02）测量；本轮复跑 PASS（764.11/185.70ms），T013 刷新证据时处置。
- R3-P3-1 DD 残留（已文档化为界，R4-5 修措辞）、R3-P3-2 扩展年份、R3-P3-7 程序化重建复杂度：登记在册，不阻塞。

## 7. 裁定汇总

FIX-T012-R2 结构性关闭了 R3 唯一 P1（N8）：区间有效集消除闭包保留、DFS 调度消除层边界保留、流式内核消除有效子序列物化、预算 + 自动化门禁兜底。校验合法面全形状（门禁六形状 + 本轮六类新形状，含 500k 包络）在 512MiB 下完成，合法最大估算 97.2MiB（2.63× 余量），语义与旧版逐字节一致，DD 界未扩大。R3 的 P3 批次逐项落地（3 修复、1 文档化、3 登记）。

新发现 2 项 P2（R4-1 程序化洞密集估算缺口、R4-2 超大 period 全函数回归）均在校验包络外、产品路径不可达，不构成 P1；3 项 P3（R4-3 摘要瞬时、R4-4 门禁假绿、R4-5 DD 措辞）。按计划 §12.2「所有 P0/P1 关闭；P2 登记」，**P0/P1 已归零，允许进入 T013 冻结流程**；建议在 T013 窗口内顺手修复 R4-2（一行）与 R4-1（包络外定价），并补 R4-4 门禁断言，以免 GPT 终审以预算/全函数承诺为据回退。

VERDICT: P0=0 P1=0 P2=3 P3=8
