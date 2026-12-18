# P051 WarmupMap — T012-R2 独立复审报告（FIX-T012-R 关闭核查 + 新一轮对抗复扫）

- 审查对象：`4da4be1`（`P051-FIX-T012-R: exact SMA sums, overflow bounds, stability propagation, report fields, editor CRUD, memory release and P2 batch`），基线 `d83eb57`。
- 审查方式：独立新会话复审员，未参与施工。每条 R2 发现均亲自复现（重跑 R2 复现脚本 + 自写对抗探针），不接受施工员自报。规格锚点：`PROJECT_BOOK.md` §4/§6/§7/§8/§9.3/§10/§11、`IMPLEMENTATION_PLAN.md` §12.2、`docs/ADR/ADR-003`、`docs/INPUT_CONTRACT.md`、R2 报告 `evidence/reviews/INDEPENDENT_REVIEW_R2.md`。
- 本轮探针（均落 `evidence/reviews/`）：`t012r2-probes.ts`（127 项，A–G 节）、`t012r2-sweep.ts`（H 节全新复扫）、`t012r2-exact.ts`（N1 精确性量化，BigInt 精确算术对照）、`t012r2-memory.ts`（N8 对抗内存形状）。运行：`npx vite-node evidence/reviews/t012r2-*.ts`；内存脚本经 esbuild 打包后在 `--max-old-space-size` 上限下运行。

## 0. 门禁复跑（亲自复跑，exit 码）

| 门禁 | 结果 |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm run test` | exit 0，362/362（13 文件；PARITY groups=326 maxAbsErr=7.105e-15） |
| `npm run build` | exit 0 |
| `npm run test:e2e` | exit 0，22/22 |
| `npm run verify:release` | exit 0，structure OK（29 files, 8 scripts；仍为结构检查，见 §4 已知未关闭 P2） |
| `node scripts/benchmark.mjs`（§9.3） | exit 0，large p95=955.52ms（≤2000 PASS），medium p95=244.65ms（≤500 PASS） |

R2 复现脚本重跑：`t012r-repro.ts` 29 PASS / 1 FAIL（V7a，见 §1 裁定核实）；`t012r-probes-r2.ts` 17 PASS / 1 FAIL（Q5 "plain ok"，见 §1）；`t012r-verify-r1.ts` confirmed=2 / not-confirmed=7（残留 CONFIRMED 为 RSI(1) 值独立性真性质与 P1d 尺寸上限按设计拒绝，均非缺陷）；`t012r-verify-r2.ts` confirmed=1 / not-confirmed=6（残留 CONFIRMED 为 P3-1 `-0`→`+0` 导出规范化，即修复选定行为）。全部缺陷项翻转。

## 1. 两个已知裁定的独立核实

**V7a FAIL = N4 修复生效（YEAR_OUT_OF_RANGE）——裁定成立。** V7a 原期望「偏移跨界年份被接受」；现行为：`0000-01-01T00:30+01:00` 与 `9999-12-31T23:00-02:00` 在 validate 以 `YEAR_OUT_OF_RANGE` 结构化拒绝（路径精确到字段），边界内侧（UTC 恰为 0000-01-01T00:00Z、9999-12-31T23:00Z）接受且导出 round-trip digest 一致；`isoFromMs` 越界抛带 `code="YEAR_OUT_OF_RANGE"` 的结构化错误，`executeAnalysis` 对程序化越界输入返回结构化错误不抛异常（探针 D1 全过）。三条路径（validate / export / Worker）一致，不再有「校验接受→导出不可解析→Worker 拒绝」的断裂。注：修复选择「边界拒绝」而非 R2 建议的「扩展年份往返」；与 N2 `|close|≤1e15`、N12 128MiB 上限同一处理模式（实现边界在 `docs/INPUT_CONTRACT.md` 明示），关闭成立；扩展年份支持留作可选增强（R3-P3-2）。

**Q5 "plain ok" FAIL = 探针缺陷——裁定成立。** 探针 CSV 缺 `available_at` 列；规格 §7.1 明列 CSV 字段为 `open_at,close_at,available_at,close`，可选列仅 `open,high,low,volume`，故列必填、空值默认 `closeAt`（§6.1）与规格一致，`CSV_MISSING_COLUMN` 正确。本轮以正确表头重测 CSV 严格性（探针 E1–E12）：plain 通过、hex/NaN/千分位/空 close 均 `CSV_INVALID_NUMBER`、指数记法接受、未知列 `CSV_UNKNOWN_COLUMN`、可选列非数值拒绝、无时区 `MISSING_TIMEZONE`、CRLF 与 BOM 接受、导出 round-trip 深相等。

## 2. 逐项关闭结论

### P1（R2 共 8 项：7 CLOSED，1 NOT-CLOSED）

**N1 SMA 滚动和浮点残留 — CLOSED**（残留 R3-P3-1）。TwoSum double-double 补偿滑动和（`indicators.ts` `ddAdd`/`computeSMA`，SMA(1) 恒等快路径，非有限状态窗口重建）。与 BigInt 精确算术对照：经典例 `[2^53,1,1]`、混合符号 1e15、随机单量级 18,733 窗口滑动值与 fresh-window 逐位相等（A1/A2）；200k 交替 ±1e15 SMA10000 与精确值逐位相等（A3/E3）；三级链窗口外 bar 扰动逐位不可见（A4）；EMA 种子逐位精确（A6）。与 Oracle Kahan 的分歧：生产 DD 更精确（Kahan 侧误差达 1 ulp@1e15=0.125，A5），parity 容差内。窗口外影响在极端指数混合下不绝对为零（E1/E2：bar0 扰动对远端窗口影响 ≤1.4e-17 绝对值，窗口尺度相对误差 ≤~1 ulp），校验域内（|close|≤1e15、和≤1e19）不可能翻转有限性，报告（仅索引/时间/状态）不受影响——降为 P3 残留。

**N2 有限 close 溢出 — CLOSED。** 三层：validate `CLOSE_OUT_OF_RANGE`（|close|>1e15 拒绝，=1e15 接受，B2）；内核非有限→null；`usableIndex` 前进到首个有限稳定值，DEFINED 必有有限值，`requiredHistoryBars=usableIndex+1`（DEFINED）否则稳定闭式（≥barCount+1），N20 一并关闭。±1e15 全链（SMA/EMA/RSI/链式）有限且 READY（B1）；程序化内洞场景 usable 前进、signal/req/status 三者一致、无 READY-at-null（B3）；洞尾场景 INSUFFICIENT + fua=null + req≥barCount+1（B5）；全溢出链 INSUFFICIENT（B6）。校验域内无洞可证：period≤10000、|值|≤1e15 ⇒ 和≤1e19，EMA 凸组合有界，RSI 比值有限。

**N3 EMA(1)/RSI(1) 全前缀等待 — CLOSED。** depStart：EMA(1)=k、RSI(1)=上一有效输入索引（含洞时与内核 valid 子序列一致）；链式下递归父 depStart 正确（G5：RSI1(SMA5) 窗口经父窗口达 bar0；H9：稳定窗口达 bar3、bar2 迟到被排除）。R2 复现翻转（verify-r1 P1a NOT-CONFIRMED）。

**N4 偏移跨界年份 — CLOSED**（边界拒绝模式，见 §1）。

**N5 子指标绕过父 minHistoryBars — CLOSED。** ADR-003 三序列模型（full/stable/effective）实现与文档一致：stable=父 effective 上的内核，usable=首个有限 stable 值 ≥max(stableFdi, mh−1)，fua 用 stable depStart；`firstDefinedIndex` 保持 full 公式口径不被传播污染。手算核对：三级链 mh 逐级声明（C1：usable 4/5/8、fdi 1/2/4、req 5/6/9）、父 mh 主导（C2/C6 恒等包装 signal=4）、子 mh 主导（C5 usable11）、EMA/RSI 子 stableFdi=父usable+offset（C3）、mh 与迟到 availableAt 叠加（C4：窗内迟到推迟、窗外忽略、usable bar 本身迟到）、多周期 Gate（G6）、声明顺序无关（H8）。校验闭式（validate `stableClosedUsable` 折叠）与 availability 闭式逐项同构，根坐标口径一致（N10 同关）。

**N6 单参 exportReport 必填字段 null — CLOSED。** `WarmupReport.baseSeriesId/evaluation` 全路径填充（含 INVALID_INPUT）；单参导出 §7.3 字段非 null（D2）；WM-A evaluation=`{2026-01-05T09:30:00Z, 2027-01-01T16:00:00Z}`。

**N7 编辑器不能新建/改 kind/输入 — CLOSED。** DataPanel 草稿编辑器：新建（id/kind/输入/period）、删除、改 kind、改输入、必需成员，全部经草稿→`validateInput` 单一边界，校验失败保留草稿并列出 code/path/message（源码核对 + E2E CRUD 用例：建 SMA10(daily-sma-100)→lost 1,416、改 EMA 保持、删除恢复 1,299）。非法组合拦截（探针 F1–F8）：重复 id `DUPLICATE_ID`、环/自引用 `CYCLE_DETECTED`（输入选项另排除自身与后代）、删父 `MISSING_REFERENCE` 指子路径、跨序列改输入合法重导 timeframe、kind SMA→RSI 使 mh100 失效报 `MIN_HISTORY_TOO_SMALL`（需 101）、period 2.5/10001、清空必需集。残留 UI 小疵见 R3-P3-4。

**N8 最大合法工作量堆溢出 — NOT-CLOSED（P1 残留）。** 引用计数释放已落地且对 R2 原形状有效：256 叶子、256 链、comb 形状在 `--max-old-space-size=512` 下均 exit 0（heapUsed 152/235/355 MiB）。但两个全合法（validate 通过，已实测）对抗形状仍 OOM abort（exit 134，无报告、无结构化错误）：

| 形状（200,000 bars × 256 节点） | 512MiB | 1024MiB | 1650MiB | 默认堆 |
|---|---|---|---|---|
| leaves256（R2 原形状） | ✅ 11.2s | — | — | — |
| chain256 SMA10000 | ✅ 6.4s | — | — | — |
| comb（128 链+128 侧叶） | ✅ 10.9s | — | — | — |
| layered（128 父 SMA10000 mh15000 + 128 子 SMA2） | ❌ OOM | ❌ OOM | ✅ RSS 926MiB | ✅ RSS 1201MiB |
| chain256mh（256 链 SMA100，逐节点 mh） | ❌ OOM | ❌ OOM | — | — |

根因两处（源码核对）：① 拓扑按 depth 分层（`graph.ts` layer-bucketed order），128 个 depth-0 父节点全部计算完才轮到子节点，层边界上 128 份工作条目（full 数组 + mh 掩码 effective 副本）同时存活 ≈410MB；② `depStart` 以闭包链实现，每节点的 `depStartFull/Stable` 闭包捕获其 `validIndices` 数组并引用父闭包，`working.delete` 后祖先的索引数组仍被后代闭包链保留——256 链 × 2 数组 × 200k SMI ≈410MB，且 mh 链 stable≠full 使数组翻倍。`availability.ts` 头注释「peak working memory is O(chain frontier x n)… completes under a 512 MiB heap cap」对上述合法形状不成立。共享父多子正确性无误（shared 形状与复制父图逐项相等，无提前释放）。修复方向（任一或组合）：depStart 改紧凑表示（校验域内序列连续：firstValid+count+洞例外，消除闭包保留）；拓扑调度改为释放感知顺序（如 DFS/优先释放父的 Kahn tie-break）压低层边界峰值；或对工作集设 V×n 预算并结构化拒绝。另须把 layered/chain256mh 形状纳入自动化内存回归门禁（现 `scripts/memory-regression.ts` 仅手动运行且只测叶子形状）。

### P2（R2 共 13 项：12 CLOSED，1 已知未关闭）

- **N9 主线程回退阻塞/取消失效 — CLOSED。** `executeAnalysis` 分阶段（validate→yield→analyze→yield），取消返回结构化 `CANCELLED`；探针 G3：validate 前取消 stages 恰为 `["validating"]`、analyze 后取消丢弃结果；App 以 seq 守卫丢弃过期结果，Worker 取消走 terminate+重建；横幅文案已改为如实描述。E2E fallback 用例（含大导入取消）通过。竞态复核：取消与重跑交错时旧 outcome 被 seq 守卫丢弃，无陈旧报告。
- **N10 链式 mh 校验口径 — CLOSED。** 根坐标稳定要求校验（SMA10(SMA20) mh10 拒绝需 29、mh29 接受；子 mh4 在父 mh5 下拒绝需 5），policy 标签与报告口径一致（C2/C7/D4）。
- **N11 input 畸形静默归一化 — CLOSED。** type 判别严格、异形键 `UNSUPPORTED_FIELD` 精确到键路径、无 type 双形 `INVALID_TYPE`、spec 形与判别形均接受（D3）。
- **N12 字节上限拒绝模式合法文档 — CLOSED**（文档边界模式；128MiB 上限与计数界在 INPUT_CONTRACT 明示为实现边界，不再声称无合法输入被拒）。
- **N13 CSV 声明粘贴无守卫 — CLOSED。** `parseCsvDeclarations`（DataPanel:153）128MiB 守卫在 JSON.parse 前，结构化 `INVALID_JSON`/`INVALID_DECLARATIONS`/`INPUT_TOO_LARGE`（E12），`buildFromCsv` 路径已接入（DataPanel:370）。
- **N14 错误路径指错指标 — CLOSED。** `indicatorIndexById` 保留原始声明索引（D4 三处路径全对）。
- **N15 时间轴阴影与损失计数不一致 — CLOSED。** 阴影恰为 lost 评估 bars 区间 `[firstLost.openAt, lastLost.closeAt)`，无信号时全评估 bars 且 `kind="all-no-signal"`（H11）；lost=0 时无阴影。
- **N16 无信号/无执行混淆 — CLOSED。** `timelineStatusNote`/`lossStatusNote`/`gateDisplayStatus` 三视图一致区分 F2（有信号无执行）与 F3（无信号）；Gate 生效时 `st-gate-effective` 不再涂 blocked。
- **N17 损失图聚合列中点标整列 — CLOSED。** 列按段边界切分 shares、按 bar 数定宽；100 例 fuzz 份额合计逐项复现报告计数（H10）。
- **N18 WM-B 移动评估窗口 — CLOSED。** §8.2 字面：评估窗口与 WM-A 逐项相同（2026-01-05 起），100 个预热 daily bars（日历 session −100..−1，跳周末），窗口内 base/daily bars 与 WM-A 逐 bar 全等（close 按日历 session 键控），signal 全局 1299 收于 2026-01-02T16:00Z（周五）、exec 1300 开于窗口起点、lost=0（G1 + synthetic.ts 源码核对）。
- **N19 离线门禁同源前缀匹配 — CLOSED。** `isSameOrigin` 解析 URL origin 比较，`blob:`/`data:` 按 scheme，解析失败判外部；spec 内含 `127.0.0.1:41730` 反例断言（源码核对 + E2E 通过）。
- **N20 溢出时 req 低报 — CLOSED**（随 N2，B3/B5/B6）。

### P3（R2 共 4 项：2 CLOSED，2 已知未关闭）

- **P3-1 `-0` round-trip 变 +0 — CLOSED。** 导出规范化 `-0`→`0`，digest 不变、导出不动点、报告深相等（G2）。
- **P3-2 拓扑物化二次祖先列表 — CLOSED。** `ancestorsOf` 按需 O(depth) 走父链，存储状态 O(V+E)（graph.ts:113；DependencyGraph 高亮使用）。
- **已知未关闭：verify_release 结构检查 — NOT-CLOSED（P2，T013 所有）。** 仍为 T001 minimal 版（文件/脚本清单）；计划 §12.2 发布清单含 manifest/SHA256 一致性，属 T013/T014 扩展范围，FIX-T012-R 明确不在修复清单。本轮登记为 P2 已知项，不阻塞冻结（计划 §12.2：「所有 P0/P1 关闭；P2 登记」）。
- **已知未关闭：THIRD_PARTY_NOTICES 不全 — NOT-CLOSED（P3）。** 仍缺 `@types/node`、`@vitest/coverage-v8`、`scheduler`（grep 0 命中）。
- **已知未关闭：benchmark FR-12 措辞 — NOT-CLOSED（P3）。** 报告模板仍称「FR-12 end-to-end reading is closed」，缺浏览器管线 p95 与 Worker 传输计时；且 `evidence/PERFORMANCE_REPORT.md`/`performance.json` 为修复前（22:02）测量，未随 HEAD 刷新（本轮复跑 PASS：p95 955.52/244.65ms）。T013 刷新证据时一并处置。

## 3. 新发现（R3）

**[P1] R3-1 = N8 残留**（见 §2 N8）：合法最大工作量 layered/chain256mh 形状在 ≤1024MiB 堆上限 OOM abort。锚点：§7.2/§9.3/§11；`availability.ts` WorkingNode/depStart 闭包、`graph.ts` 分层拓扑。复现：`t012r2-memory.ts` layered/chain256mh。

**[P3] R3-P3-1 DD 滑动和非逐位窗口独立（极端指数混合）。** 混合指数（1e-12..1e15）随机数据：滑动值与精确值逐位一致率 18018/23220，最大绝对误差 0.125（=1 ulp@8.6e14 尺度），bar0 扰动对远端窗口最大影响 1.4e-17；三级链与精确有理组合差 ≤2 ulp@窗口尺度（E1/E2/E4）。校验域内不影响任何报告字段（有限性余量 ~289 个数量级）。修复方向：每 period 次滑动周期性重建 DD 窗口和（摊还 O(1)），或在注释中把「逐位无关」表述降为误差界。锚点 §6.2/§11。

**[P3] R3-P3-2 N4 扩展年份支持（可选增强）。** 偏移跨界的 ISO-8601 合法瞬时现被拒绝；若未来需接受，须解析器与导出同时支持 ±6 位年份并保持 round-trip。当前边界拒绝已在 INPUT_CONTRACT 明示。锚点 §6.1/§7.1。

**[P3] R3-P3-3 firstDefinedAt > firstUsableAt 的时间轴呈现。** 迟到早期 bar + SMA 窗口滑动时 fda（窗口含迟到 bar）晚于 fua（窗口已滑过），报告语义自洽（ADR-002 窗口最大），但 Timeline 行 `hasStabilityGap=false` 且 usable 标记位于 defined 标记左侧、无解释文案，易误读。复现：探针 H12（SMA5 mh12、bar0 迟 10 天：fda=avail0、fua=close11）。锚点 §4.2/§6.3。

**[P3] R3-P3-4 编辑器两处小疵。** ① 草稿 input 指向已删草稿时 select 显示首个选项而草稿值仍为已删 id（提交时 MISSING_REFERENCE 可读，但提交前显示与状态不一致）；② 两草稿同 id 时 node 选项 React key 重复。均不影响校验边界正确性。锚点 §4.1/§4.3。

**[P3] R3-P3-5 时间格式严格性边界未文档化。** 小数秒 >3 位拒绝（`INVALID_TIME`）、UTC 偏移 >+14:00 拒绝；§6.1「解析为毫秒整数」使前者可辩护，但 INPUT_CONTRACT 未记录这两条边界。锚点 §6.1/§7.1。

**[P3] R3-P3-6 BOM JSON 导入失败。** 带 UTF-8 BOM 的 JSON 文本报 `INVALID_JSON`（结构化、无崩溃）；CSV BOM 已处理。Windows 编辑器产出文件常见 BOM，建议 parseInputJson 剥离 BOM。锚点 §7.1。

**[P3] R3-P3-7 程序化溢出时 SMA 重建复杂度。** DD 状态非有限时每窗 O(period) 重建，程序化输入（绕过 validate 的 |close|>1e15）下 SMA10000×200k 最坏 O(n·period)；`executeAnalysis` 会重校验故 UI/Worker 路径不可达，仅直调 `analyzeWarmup`/`computeIndicator` 的程序化调用受影响。锚点 §9.3。

## 4. 全新复扫覆盖（§6/§7/§9.3/§11 逐条）

- **§6.2 数学**：SMA/EMA/RSI 公式、链式 fdi、周期-1、平盘 RSI 50、次正规数、200k 长跑与 Oracle 逐位/容差对照（H2/H3：RSI 与 Oracle 逐位一致，EMA maxAbs=0，SMA rel=0）无新缺陷（N1 残留除外）。
- **§6.3/§6.5 稳定与传播**：三序列语义、根坐标闭式、fda/fua 窗口最大、Gate max、迟到叠加（C/G/H 节）无新缺陷（R3-P3-3 呈现除外）。
- **§6.6/§6.7 信号/执行/损失**：全序列搜索、窗口计数、执行在窗外、信号在窗前、空窗口 rate=0、报告不变量 fuzz 200 例（G7/H10/H13）无新缺陷。
- **§6.4 图**：环/自环/缺失/重复/跨周期声明、声明顺序无关性、结果按声明序（H7/H8/F 节）；拓扑 O(V+E) 存储（P3-2 已关）；`topologicalSort` API 存在（§7.2）。
- **§7.1/§7.3 接口**：严格判别形、错误路径、年份/close 边界、CSV 严格性与守卫、digest 时区拼写不变与 availableAt 省略不变（H4/Q1）、导出确定性与不动点（G2）、单参报告字段（D2）。新发现仅 R3-P3-5/6。
- **§4 UI**：编辑器 CRUD 全路径（F 节）、三视图状态一致性（H10/H11 + 源码）、异步分阶段取消竞态（G3 + App seq 守卫源码核对）、Worker/回退同管线。无新 P1/P2。
- **§9.3 性能**：HEAD 复跑两档 p95 PASS（955.52/244.65ms）；门禁口径为 core `analyzeWarmup` 30 次 nearest-rank p95 + 原始数据，管线计时 informational——口径与 §9.3「核心分析」一致；证据文件过期（P3 已知）。
- **§10/§11**：隐私 grep 零命中（无 fetch/XHR/WebSocket/存储 API）；离线门禁谓词已修且真实断言外部集为空；确定性与输入不变更（G4）；WM-A 1299/3380/38.43%、WM-B lost=0（G1/E2E）；Oracle 独立性保持（仅 import 类型，线性扫描+直接窗口和，与生产段树/DD 滑动独立实现同一约定）；属性测试以规格文本独立推导闭式与窗口最大并逐项精确断言（非自证式重跑）。
- **门禁定义本身**：离线谓词（N19 已修）、性能口径（core p95 驱动退出码）、属性断言强度（精确等式 + 窗口不变量 + 计数谓词）均与规格对齐；唯一门禁定义缺口是内存无自动化回归（N8 残留的一部分）与 verify_release 结构级（已知 P2）。

## 5. 裁定汇总

FIX-T012-R 关闭了 R2 的 7/8 项 P1、12/13 项 P2、2/4 项 P3；两个已知裁定（V7a、Q5）经独立核实成立。唯一未关闭 P1 为 **N8 内存**：引用计数释放使 R2 原形状（叶子/链/comb）在 512MiB 内完成，但分层拓扑的层边界保留与 depStart 闭包链的索引数组保留使两个全合法最大工作量形状（layered、chain256mh）在 ≤1024MiB 堆上限 OOM abort，峰值 RSS ~1.2GB。按「P0/P1=0 才允许冻结」，**本轮不允许冻结**；建议开 FIX-T012-R2 处理 N8（depStart 紧凑表示 + 释放感知调度，或工作集预算结构化拒绝，并把对抗形状纳入自动化内存门禁），P2/P3 已知项随 T013 处置。

VERDICT: P0=0 P1=1 P2=1 P3=9
