# P051 WarmupMap — FIX-T015 定向再确认报告

- 审查对象：FIX-T015 提交 `a092e98`（父提交为 Codex 确认复审裁定 P0=0/P1=4/P2=1/P3=5 的 `bc65f07`）。审查范围为 FIX-T015 声称关闭的四项 P1（F2 RSI 定标、F3 流式摘要、F3①/N2 标签上限、N3 门禁 item 11）加 P2 F6，并复扫新代码面。
- 审查方式说明（Codex 不可用）：按计划先以小探针确认 Codex（第二账号，gpt-6.2-sol）可用性，两次探针均返回 workspace 额度耗尽（"Your workspace is out of credits"），已达简报上限 2 次。本轮因此无 Codex 意见，全部结论由协调员亲自复现得出：独立探针脚本 `evidence/reviews/codex-reconfirm-probes.ts`（62 项断言全过）、512MiB 堆上限子进程探针 `evidence/reviews/codex-reconfirm-memprobe.ts`、门禁复跑与 item 11 变异自检。原始输出存交接目录 `handoffs/P051-CODEX-RECONFIRM/raw/`。Codex 额度恢复后建议补一轮 Codex 定向意见作为第二意见，但不阻塞本轮裁定：每条结论均有可复跑的本地证据。
- 门禁复跑（协调员亲自）：typecheck exit 0；test 407/407（16 文件）；memory:gate 7/7 PASS（512MiB 上限）；verify:release 14/14（提交后干净树复跑，见 §4）。

## 1. F2 RSI 定标 — CLOSED

协调员独立复现（探针 F2a–F2h）：

- 报告三例：`[100,101,101…]` RSI(2) 在 index 1075/1076/末端恒 100（旧 1076 起 50）；RSI(5) 种子比值 3 的平尾在 index 3306 与末端恒 75（旧 74.987739 / 50）；`[0, MIN_VALUE, MIN_VALUE]` 种子 RSI(2)=100（旧 50）。损失侧镜像 `[MIN,0,0]`=0；混合种子 `[0,3·MIN,2·MIN]`=75（旧实现 3MIN/2→2MIN、MIN/2→0 会给出 100），加 5,000 步次正规尺度平尾仍恒 75。
- 100,000 步平尾：RSI(2) 逐点恒 100；RSI(5) 最大偏离 75 为 3.7e-13（除以 5 的逐步舍入游走，1e-9 容差内）。
- 定标回缩侧（大增益后平尾）：比值-3 种子 → 20,000 步平尾（scaleExp 累积）→ 中等损失 → 20,000 步平尾 → 1e12 大增益（触发已存平均量按 2^-512 回缩）→ 平尾 → 5e11 大损失 → 平尾，全程逐点对照精确有理 Oracle，最大误差 1.7e-13、无 null 错位。回缩逻辑（`scaleChange` 的 while 回缩与零变化早退）经代码核查：回缩只在缩放后入账量超 2^512 天花板时触发，两平均量同乘 2 的幂、比值精确不变；零变化早退避免了超长平尾上 0×2^scaleExp 的 NaN。
- RSI(1)：`[100,101,101,99,99,100]` → `[null,100,50,0,50,100]`；次正规变化加 3,000 步平尾后仍正确（100/50/0/100）。
- Oracle 独立性（读实现核查）：`oracleRSI`/`oracleEMA` 以 BigInt 精确差（double 的 2^-1074 单位整数表示）与 BigInt 尾数×2 的幂有理平均量递推（尾数上限 4096 位、超限最近舍入重归一化），与生产浮点递推无共享代码路径；`rsiPercent` 用 100·g/(g+l) 形式，与生产 100−100/(1+rs) 代数等价但舍入路径不同。独立性成立，不再是确认复审所指的同递推共谋。
- 生产 vs 精确参照误差界：尺度跳跃序列（1e-280 起、×1e60/×1e-90 跳变、5,000 步平尾）上 RSI(2/5/14) 最大误差 ≤3.6e-14；极端混合种子（+1e-300 后 −1e15 及镜像）与 RSI(1000) 次正规种子均 ≤6.4e-14。远在 1e-9 混合容差内。
- 有限性交互：程序化溢出域 `[1e308,-1e308,…]` RSI 输出全 null（有限性防线），无 NaN/Infinity 泄漏；定标 renormalize 以有限性守卫跳过非有限 max，无死循环路径。

结论：F2 关闭。N1（EMA 次正规）随行确认关闭：常数 MIN_VALUE 输入 EMA(3) 恒 MIN，与 Oracle 一致；稳定式的极端量级残留见 §6 P3。

## 2. F3 流式摘要 — CLOSED（校验域）；程序化残留登记 P2

- 512MiB 子进程复跑（`--max-old-space-size=512`）：worker500k（500,000 bars 三序列三指标经 `executeAnalysis`）READY、sig=19、digest `63a0a677…` 与修复前逐位一致；digest64（64MiB 平标签程序化 `analyzeWarmup`）READY。修复前两形状均 exit 134。
- 摘要值一致性：WM-A digest `30bf02a84973110737135dfba7598cf1c3f18490e23d9d57e73f99c67294c6fe` 与钉住值逐位一致；流式 digest == `sha256Hex(canonicalInputJson)` == node:crypto 三方一致。
- SHA-256 块边界：长度 0/1/54/55/56/57/63/64/65/118/119/120/127/128/129/1000/65536 × 分块 1/7/63/64/65 字节更新，与 node:crypto 逐例一致（填充 55/56/64 边界与长度编码经代码核查无误：blockLength<56 时 pad 至 56、否则至 120，64 位大端位长）。
- 流式 UTF-8 边界：3 字节字符与代理对分别置于 8190/8191/8192 字节偏移跨 8KiB scratch、孤高代理在串尾/串中、孤低代理、CJK+emoji 混排、转义密集串，与 node:crypto UTF-8 编码逐例一致；含 Unicode 标签的整输入 digest 与 crypto(canonical) 一致。`Utf8EncoderStream` 的跨 write 代理对携带经代码核查成立（尾部高代理 hold-back + finish 时 U+FFFD）。
- 预算检查前置：holey-chain 超限形状（估算 3,320,994,304 字节）加 8MiB 转义密集标签，在 512MiB 上限下结构化拒绝（INVALID_INPUT / WORKING_SET_TOO_LARGE，文案称估算 exceeds 预算），拒绝报告的摘要正常产出、无 abort。代码核查：主路径预算判定（analyze.ts:256）在任何摘要计算之前，摘要惰性求值；图失败路径先算摘要，但摘要本身流式、瞬时有界（校验域内）。

新发现（P2，见 §6）：规范串的单个字符串 token 由 `JSON.stringify` 物化，96MiB 控制字符标签（转义后 token 超 JS 单串上限）使程序化 `analyzeWarmup` 抛 RangeError，与「摘要瞬时恒定」的无条件表述不符。校验域不可达（标签上限 64/256 字符）、Worker 路径先校验亦不可达；128MiB 平标签与 64MiB 转义标签在上限下均完成。已登记 KNOWN_LIMITATIONS 并修正 INPUT_CONTRACT 表述范围。F3 的 P1 本体（校验合法输入 abort）关闭。

## 3. 标签上限（F3①/N2）— CLOSED

逐字段边界复现（探针 L0–L7）：

- 恰限通过、超限拒绝：series.id 128/129、series.timeframe 64/65、indicator.id 128/129、indicator.timeframe 64/65，均在正确路径报 LABEL_TOO_LONG，恰限时校验通过。
- 引用字段不可绕过：baseSeriesId、input.seriesId、input.nodeId、requiredIndicators[0] 各以 129 字符引用不存在 id，均报 LABEL_TOO_LONG（在引用解析前检查），无「仅 MISSING_REFERENCE」的绕过路径；129 字符 series.id 被 baseSeriesId 同长引用时两处均报 LABEL_TOO_LONG。
- 256 档：schema、kind、input.field、input.type、signalTiming、executionTiming 各 257 字符均报 LABEL_TOO_LONG（枚举校验前）。
- 200 节点 × 上限标签（128 字符 id + 64 字符 timeframe）：校验通过、分析完成、exportReport 不抛错且可解析（200 行，导出长 107,072 字符）。N2 的导出失败在校验域内关闭：最大标签展开有界（256 节点 × 192 字符量级），单串上限不可达。
- 长度按 UTF-16 码元计（`.length`）：星平面字符每字 2 码元，上限在字节意义上仍有界（128 码元 ≤ 512 字节 UTF-8），无绕过面。

## 4. 门禁 item 11 / item 10（N3/F7）— CLOSED

- 变异自检独立复跑：把最新裁定文件 FIX_T015_CONFIRMATION.md 的 P1 临时改 1 后运行 verify:release，item 11 FAIL 并点名该文件 P1=1；恢复后 item 11 PASS。谓词读工作树内容、按最后 git 提交时间取最新裁定，与 FIX-T015 的变异日志一致（日志含 [FAIL] 11. 证据）。
- item 10 zip↔manifest：release/ 产物存在时重算 zip sha256 与 manifest 比对、并校验 source_commit 为 HEAD 祖先（代码核查）；干净树复跑 verify:release 14/14 PASS，item 10 报告 release binding 复核通过。本轮提交后树干净，item 10 的 dirty 守卫未误报。
- 残留观察（不计级）：item 11 的新旧排序以秒级 git 提交时间、并列时以文件名字母序取末位；同秒提交两个裁定文件时字母序靠后者胜出。本轮裁定文件按提交顺序单调递增，无实际歧义；后续轮次保持一轮一裁定文件即可。

## 5. F6 程序化时间戳 — CLOSED

`executeAnalysis` 程序化路径复跑（探针 F6）：evaluation.start=9e15 与 end=−9e15 → YEAR_OUT_OF_RANGE；bar openAt=NaN、closeAt 小数、availableAt=Infinity、evaluation.start 小数 → INVALID_TIME；全部结构化返回、无抛错（旧行为 RangeError / 静默截断）。`isoFromMs(NaN)` 抛结构化 IsoOutOfRangeError；含越界时间的报告经 exportReport 抛 IsoOutOfRangeError 而非裸 RangeError。年份边界 0000 与 9999 正常。代码核查：isoFromMs 先判非整数/非有限、再判 NaN 年份与年份范围，不再落入 toISOString。

## 6. 新代码面复扫与新发现

复扫范围：RSI 定标触发条件与有限性交互（§1）、流式 SHA-256 长度填充与块边界（§2）、标签上限与既有夹具兼容（WM-A/B/C/E 夹具校验与真值不变，test 407/407 含 parity groups=326 不变）。新发现两项，均已登记 KNOWN_LIMITATIONS：

**[P2] R1 规范串 token 物化使程序化 analyzeWarmup 在转义密集巨标签上抛 RangeError。** 复现：512MiB 上限下程序化输入 timeframe 为 96MiB 控制字符（\u0001），`analyzeWarmup` 在 computeInputDigest 的 `JSON.stringify` token 处抛 `RangeError: Invalid string length`（exit 1，未捕获），违反 analyzeWarmup「never a throw」的文档承诺与 INPUT_CONTRACT 原「constant transient under 64 KiB at any input size」表述。64MiB 转义标签（token 384MiB）与 128MiB 平标签均完成，故触发需 ≳80MiB 量级的转义密集程序化标签。不可达面：validateInput 标签上限（64/256 字符）使校验合法输入不可能携带此类标签；executeAnalysis 先经 inputToRaw→validateInput，Worker 路径结构化拒绝。定级 P2 的依据：与 F6 同类（程序化路径结构化承诺被打破），但触发输入远在校验包络之外且产品路径不可达，不构成 P1。修复方向：规范串字符串改流式 JSON 转义发射，替代逐 token JSON.stringify。本轮已修正 INPUT_CONTRACT 表述范围并登记。

**[P3] R2 EMA 稳定式在极端量级异号输入上返回 undefined 而非有限值。** 复现：EMA(2) 输入 [1.7e308, 1.7e308, −1.7e308]，index 2 的 x−ema 溢出为 −Infinity，有限性防线报 null；旧两乘式会给出约 −5.67e307。校验域 |close|≤1e15 且链式指标输出有界，不可达；结果是结构化 undefined、无抛错无非有限泄漏。登记即可，修复（溢出时回退两乘式）为可选后续项。

其余复扫无新 P0/P1：RSI 定标在种子期与递推期共用同一 scaleChange/renormalize 路径，种子除法后再次 renormalize；scaleExp 无上界累积时零变化早退与回缩 while 均有界（回缩以 scaleExp>0 为条件、每步 −512）；Sha256 的 bitLength 以 double 计（输入有界 ≪2^53 字节）；标签上限对既有夹具与 WM 真值零影响（oracle_outputs 无 diff，test 全绿）。

## 7. 裁定汇总

FIX-T015 声称关闭的四项 P1 经独立复现全部关闭：F2 定标在报告三例、100k 平尾、种子 MIN 侧、回缩侧与 RSI(1) 上均成立且 Oracle 已真正独立；F3 流式摘要在 512MiB 上限下两形状完成、摘要逐位不变、UTF-8 与块边界对抗例全过、预算前置后超限输入结构化拒绝；标签上限逐字段边界与引用绕过面全封、200 节点上限导出成立；item 11 变异自检 FAIL/PASS 双向成立、item 10 冻结绑定复核通过。P2 F6 关闭。新发现 P2 一项（R1 程序化 token 物化，已登记并修正契约表述）、P3 一项（R2 EMA 极端量级 undefined，已登记）；既有登记 P3 两项（F1 残差、F8 计数保守性）维持。P0=0、P1=0——满足 §12.2「所有 P0/P1 关闭；P2 登记」，可重新冻结后送 GPT 终审。唯一保留：本轮无 Codex 第二意见（额度耗尽，两次探针已记录），结论全部基于可复跑的本地证据；Codex 额度恢复后补一轮定向意见为建议项，不阻塞冻结。

VERDICT: P0=0 P1=0 P2=1 P3=3
