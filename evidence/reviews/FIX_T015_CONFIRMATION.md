# P051 WarmupMap — FIX-T015 修复确认记录

- 修复对象：Codex 确认复审裁定 P0=0/P1=4/P2=1/P3=5 的冻结候选（`evidence/reviews/CODEX_CONFIRMATION.md`，source_commit `79d0569`，HEAD `bc65f07`）。
- 修复轮：FIX-T015（本提交）。每项均有 fail-before（旧代码复现日志，`evidence/tests/fix-t015/fail-before-*.log`）与 pass-after（`evidence/tests/fix-t015/pass-after-*.log`、`evidence/reviews/fix-t015-verify.ts` 12/12 PASS、回归测试 `tests/core/fix-t015.test.ts` 27 项）。
- 门禁（修复后全量复跑）：typecheck exit 0；test 407/407（380 既有 + 27 新增；PARITY groups=326 comparisons=79317，与确认复审 §0 同计数）；build / e2e / memory:gate / verify:release 见提交后复跑记录（verify 14/14）。

## 逐项关闭

**[P1] F2 RSI Wilder 平均量下溢 — CLOSED。** `computeRSI` 把 avgGain/avgLoss（含种子期 gain/loss 求和）置于共同的 2 的幂定标之下：每步种子累加与递推后，若 max(avgGain,avgLoss) 为正且 < 2^-900（远在次正规边界 2^-1022 之上、53 位精度完整），两者同乘 2^512（浮点精确、比值不变）；入账的 gain/loss 同尺度缩放，过大时先把已存平均量按 2^-512 回缩。报告三例全过：`[100,101,101…]` RSI(2) index 1076 = 100（旧 50）；RSI(5) 平尾 index 3306 与末端 = 75（旧 74.987739 / 50）；`[0, MIN_VALUE, MIN_VALUE]` 种子 = 100（旧 50）。100,000 步平尾：RSI(2) 逐点恒 100；RSI(5) 最大偏离 75 为 4e-13（除以 5 的逐步舍入游走，容差 1e-9 内）。长平尾后大涨/大跌入账尺度正确（回缩路径回归覆盖）。Oracle 独立化：`oracleRSI`/`oracleEMA` 改精确有理数实现——double 以 m×2^e 精确表示（2^-1074 单位整数），变化量为 BigInt 精确差，Wilder 平均量为 BigInt 尾数×2 的幂有理数（尾数上限 4096 位、超限按最近舍入重归一化，相对误差 <2^-4000/步；指数独立跟踪，下溢不可能）。与生产浮点实现真正独立，随机 parity 仍走容差对照。

**[P3] N1 EMA 次正规丢失 — CLOSED。** EMA 改稳定式 `ema + alpha*(x-ema)`：常数 MIN_VALUE 输入恒为 MIN_VALUE（旧 `[null,null,MIN,0,0]`）；手算真值表不变（EMA5 251/15、757/45 等逐项通过）。

**[P1] F3 摘要瞬时内存 abort — CLOSED。** ① SHA-256 改流式增量：`Sha256` 类分块 update（64 字节块缓冲），规范化序列化逐 token 喂入（逐 bar 发射），UTF-8 编码流式化（固定 8KiB scratch、代理对跨块携带），删除 `number[]` 物化与整串/填充拷贝；摘要值与旧实现逐位相同（WM-A inputSha `30bf02a8…` 钉住断言、500k 形状 digest `63a0a677…` 与修复前一致、node:crypto 交叉核对含 Unicode/孤代理/块边界）。② 工作集预算检查前置：`analyzeWarmup` 在主路径先做图构建与预算判定，摘要惰性计算；流式后摘要瞬时为常数（<64KiB），估算器注释已注明不计入估算的依据。③ Worker 路径：`executeAnalysis` 在校验后释放 raw 交换副本；500,000 bars 三序列三指标在 `--max-old-space-size=512` 下 READY（sig=19），修复前同形状 exit 134。64MiB 标签程序化输入同上限 READY（修复前 134）。

**[P1] F3①/N2 标签长度无界 — CLOSED。** `validateInput` 新增 LIMITS：`maxIdLength=128`（series[].id、indicators[].id、baseSeriesId、input.seriesId/nodeId、requiredIndicators[]）、`maxTimeframeLength=64`（series[].timeframe、indicators[].timeframe）、`maxLabelLength=256`（schema、kind、input.type、input.field、strategy timings，枚举校验前检查），错误码 `LABEL_TOO_LONG`，逐字段列于 INPUT_CONTRACT。回归：64MiB timeframe 被拒（`series[0].timeframe`）；200 节点×上限标签（128 字符 id + 64 字符 timeframe）校验通过、分析 READY、exportReport 可解析（200 行）；上限内正常输入不受影响（WM 夹具全过，WM-A 校验通过）。

**[P1] N3 item 11 门禁假绿 — CLOSED。** `verify_release.mjs` item 11 改为扫描 `evidence/reviews/*.md` 全部 VERDICT 行，取最新复审裁定（按文件最后 git 提交时间排序、未提交文件按 mtime；每文件取其最后一行 VERDICT），断言 P0=P1=0；R4 历史标记降为辅助的修复在场证据，并新增 FIX-T015 标记（RSI 定标、流式 SHA-256、LABEL_TOO_LONG、fix-t015 回归测试、item11 变异日志）。变异自检：仅改门禁、未修代码时 item 11 FAIL（`evidence/tests/fix-t015/item11-mutation.log`，裁定引用 CODEX_CONFIRMATION P1=4）；修复后 PASS。

**[P3] F7 item 10 冻结绑定 — CLOSED。** item 10 在 `release/RELEASE_MANIFEST.json` 存在时重算 zip sha256 并与 manifest `zip_sha256` 比对，且校验 manifest `source_commit` 为 HEAD 祖先；无 release 产物时保留 T013 的 git 侧一致性口径。

**[P2] F6 程序化时间戳 RangeError — CLOSED。** `isoFromMs` 先判非整数/非有限（`INVALID_TIME`），再判 NaN 年份与年份范围（`YEAR_OUT_OF_RANGE`），不再落入 `toISOString()` 抛裸 RangeError；小数 epoch 显式拒绝而非静默截断。回归覆盖：NaN openAt 程序化调用经 `executeAnalysis` 结构化拒绝（INVALID_TIME）、9e15 为 YEAR_OUT_OF_RANGE、小数 epoch 为 INVALID_TIME、exportReport 抛结构化 IsoOutOfRangeError。

**[P3] F1 SMA 残差注释 — CLOSED（文档）。** `indicators.ts` 注释改准确表述：窗外 bar 的贡献为历史尺度界内的 double-double 残差（登记界内），删除「逐位恢复」过强断言；残差本身仍按 INPUT_CONTRACT 数字注记登记（见下 P3 登记）。

**[P3] F5 ADR-002 period-1 精修未记录 — CLOSED（文档）。** ADR-002 Decision 节补 N3 注记：EMA(1) depStart(k)=k、RSI(1) depStart(k)=上一有效输入，EMA/RSI 全前缀规则限定 period>1，并引用 F5 探针证据（sig=3/lost=3 与 EMA(2) 对照）。

**[P3] F8 cap 警告文案 — CLOSED。** 拒绝警告分两支：预检拒绝称估算 exceeds 预算；运行时 cap 拒绝称估算 within 预算但 cap 被超，并写明计数口径（累计创建的 full+stable+effective run 列表）。确认复审原形状复跑：估算 260,524,288 字节（248.5MiB）within 预算、累计 runs 2,072,178 > cap 2,071,806，文案与计数一致。计数口径保留累计创建量（保守的第二道防线），已在 INPUT_CONTRACT 与 KNOWN_LIMITATIONS 写明。

## Oracle diff（逐项）

- `oracleRSI`/`oracleEMA`：double 递推 → 精确有理数（见 F2）。手算真值表（ORACLE_EXPECTED §2，SMALL_PRICES）逐项不变：oracle.test 18 项全过，EMA5/RSI5 期望分数（251/15、2400/37 等）与有理数结果一致（toBeCloseTo 9 位内，实际为精确分数的双精度转换）。
- 新增期望（旧 Oracle 与生产共同错误、现已纠正）：RSI 平尾恒 100/75、次正规种子 100、EMA 常数 MIN_VALUE 恒定。无既有真值变化：WM 场景真值（WM-A 1299/3380、sig 1299、exec 1300 等）与 inputSha 全部不变（oracle_outputs.json 无 diff）。
- Parity：groups=326、comparisons=79317 与确认复审 §0 同计数；maxAbsErr 由 7.105e-15 变为 1.421e-13——旧数是对同递推 Oracle 的自洽误差，新数是对精确有理参照的真实误差，仍远在 1e-9 混合容差内。生产 EMA 稳定式与旧两乘式逐位差异至多数 ulp，容差内无真值变化（手算表断言不变）。

## P2/P3 登记（不阻塞）

- F1 残差：SMA 窗口值在指数混合数据上保留历史尺度界内（约 0.5 ulp@历史尺度）的绝对残差，已登记于 INPUT_CONTRACT 数字注记与 KNOWN_LIMITATIONS；报告字段不受影响（确认复审 §3 归纳界证）。维持登记，不追逐逐位窗口独立性。
- F8 计数保守性：运行时 cap 按累计创建 runs 计数，会拒绝个别预算内可完成的程序化形状（确认复审实测关 cap 后约 70MiB 堆完成）；校验合法输入永不触 cap。文案已与口径一致；改保留量口径为可选后续项。

VERDICT: P0=0 P1=0 P2=0 P3=2
