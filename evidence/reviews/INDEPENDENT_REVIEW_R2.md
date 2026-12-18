# P051 WarmupMap — T012 复审报告（FIX-T012 修复核查 + 全面复扫）

- 审查对象：`38b4d55`（main，含 FIX-T012 `85157f5` 与协调员门禁复跑 `38b4d55`）。基线：协调员亲自复跑 `npm run test` 319/319（12 文件，2026-12-14 22:09 GMT）。
- 审查方式：Codex `gpt-6.2-sol`（第二账号 `CODEX_HOME=~/.codex-acct2`，二进制 `codex-0.177.3`，仓库目录内 `codex exec --approve-for-me`，提示词走 stdin）两轮独立复审——轮 1 修复核查（VERDICT P0=1/P1=4/P2=2/P3=1）、轮 2 全面复扫（VERDICT P0=1/P1=9/P2=8/P3=3，含 3 项已知未关闭）。两轮均未触发 cybersecurity-risk flag，无回退。原始输出：交接目录 `handoffs/P051-T012-R/raw/codex_round1_out.txt`、`codex_round2_out.txt`。
- 协调员核对职责：Codex 每条 P0/P1 均由协调员以最小 local behavioral test script 亲自复现后才登记（`evidence/reviews/t012r-verify-r1.ts` 12/12 确认、`t012r-verify-r2.ts` 8/8 确认、`t012r-memtest.ts` 内存复现、`t012r-repro.ts` 修复正向核查 31/31、`t012r-probes-r2.ts` 轮 2 区域探针）；P2/P3 逐条源码核对；引用行号抽查 14 处全部准确。严重度以协调员裁定为准，与 Codex 不一致处逐条注明理由。
- 规格锚点：`PROJECT_BOOK.md` 1.0.0（§4/§6/§7/§8/§9.3/§10/§11）、`IMPLEMENTATION_PLAN.md`（§4/§9/§12.2）、`docs/ADR/ADR-002`、首轮报告 `evidence/reviews/INDEPENDENT_REVIEW.md`。

## 1. 四项修复关闭结论

### FIX-1（原 P1-1 消费窗口 max）— CLOSED（原缺陷关闭；同域新缺陷见 N1/N2/N3）

窗口外迟到 bar 不再推迟纯 SMA 链：协调员复现 R3 场景（SMA5+minHist11+bar0 晚 10 天 → `firstUsableAt=2026-01-05T15:00Z`、signal 10、lost 10、READY）及深度-3 SMA 链窗口内外、SMA(RSI)/RSI(SMA)/EMA(SMA) 全前缀、单调等价、n=1 线段树共 14 例全过（`t012r-repro.ts` V1–V6）。depStart 递归与 §6.2 有限窗口、§6.5 步骤 3、§11 无前视的合读一致；`depStart(firstDefinedIndex)=0` 在连续有限值域成立；门禁读 `firstUsableAt`（`analyze.ts:218-222`），`firstDefinedAt > firstUsableAt` 时不误用（V1a 实测）。Oracle 独立线性扫描实现窗口 max（`oracle.ts:252-264,300-321`），属性测试断言窗口不变量且含 window-bite 覆盖断言——首轮的 parity 盲区已消除。残留：窗口定义假设「计算值只依赖窗口内 bar」，被滚动和浮点残留（N1）与周期-1 递归零权重（N3）在边缘域打破；溢出使值域非连续（N2）。

### FIX-2（原 P2-1 年份 0000–0099）— CLOSED（字面解析关闭；偏移跨界新缺陷 N4）

0000-02-29 接受（`-62162121600000`）、0099-02-29 拒绝、0001/0099 字面解析、0099 导出回写 `0099-…` 且 round-trip 深相等（V7c–V7e）。新缺陷在偏移把 UTC 年份推出 0000–9999 时：导出产生带符号扩展年份、解析器拒绝（N4）。

### FIX-3（原 P2-2 requiredHistoryBars 根坐标）— CLOSED（有限值域关闭；溢出域见 N2 附带 P2）

深度-3 未定义链 3/5/7 传播、minHist 主导时 `req=usableIndex+1`、超数据 OOR 时 req=50/usable=49/INSUFFICIENT/fua=null、链式 minHist=15 时 req 保持根坐标 29（V8a–V8e）。校验口径与报告口径不一致（N10）与溢出下低报（N2 附带）为残留。

### FIX-4（原 P2-4 导入大小守卫）— CLOSED（守卫生效；残留 N12/N13）

UTF-8 字节计数全域正确：2 字节字符精确计数、代理对 4 字节/2 单元、孤代理 3 字节、恰 128 MiB 通过、超 1 字节拒绝（V9a–V9g）；JSON 在 `JSON.parse` 前、CSV 在 `physicalLines` 前、DataPanel `file.size` 预检三路一致（同上限/同错误码）。现实最大合法文档约 85 MiB（500k bar 4 空格缩进估算），不误拒；「无合法输入被拒」的注释断言不成立（N12），CSV 声明粘贴路径未守卫（N13）。

### P3 benchmark 注记 — CLOSED（措辞残留 P3-3）

生成耗时独立计时、核心两档 p95 驱动退出码、管线计时标 informational 均属实；「FR-12 end-to-end reading is closed」措辞仍夸大（无 Worker 传输、无管线 p95）。

## 2. 新发现登记（协调员复现确认）

### P1（8 项）

**[P1] N1 SMA 滚动和浮点残留使窗口外 bar 影响已开门的值** — §6.2/§6.5/§11 — `indicators.ts:182-192`（滚动和）、`availability.ts:242-249`（depStart）— 复现：closes `[2^53,1,1]`，SMA(1) 在 idx1 得 0（应为 1）；改 bar0 为 `2^53-1` 得 1。bar0 迟到 + minHist=2 时门在 bar1 开启，而该值仍依赖未到达的 bar0；污染传导至链式 SMA2(SMA1)（0 vs 0.5）。影响：ADR-002 的 depStart 前提「计算值只依赖窗口」被实现打破，属前视类不变量破坏；报告索引/时间不受影响（除非污染翻转有限性，见 N2），触发需 ~1e16 量级 close。Codex 两轮均评 P0；协调员降为 P1：普通输入报告无误，触发域为极端量级合法输入。修复方向：窗口和精确重算（或 Kahan/成对求和）使 SMA 值只依赖窗口。

**[P1] N2 有限 close 溢出产生非有限指标值与错误状态** — §6.2/§6.3/§11 — `indicators.ts:182-212,217-254`、`availability.ts:223,275-287`（`posOfIndex<0` 回退）— 复现一：closes `[1,1,MAX,MAX,1×1024]`，SMA2→SMA2 子节点 minHist=4：父值 idx3 起为 Infinity（子内核按无效跳过形成内洞），子 `usableIndex=3` 处值为 null，却报 DEFINED/READY、signal=3。复现二：closes `1e308×6`，SMA2 上游报 DEFINED（值全 Infinity），下游 SMA1 报 INSUFFICIENT_HISTORY、lost=100%。EMA(2) 种子和溢出为 Infinity；RSI(2) 交替 ±1e308 得 NaN。影响：`usableIndex` 指向无值索引、状态与损失全错；根因是内核不守溢出且可用性假设「首次定义后连续有值」。附带 P2：溢出推迟首个有限子值时 `requiredHistoryBars` 低报（usable=1025 而 req=4，`availability.ts:253-275`）。

**[P1] N3 EMA(1)/RSI(1) 无谓全前缀等待** — §6.2/§6.5 — `availability.ts:242-249`、`indicators.ts:205,248` — 复现：closes `[10..60]`、bar0 迟到、minHist=3：EMA(1)（值=当前输入，α=1）与 RSI(1)（只依赖 k-1,k 两根，实测改 bar0 不影响 idx2 值）均等 bar0，报 NO_EXECUTABLE_BAR、lost=6/6。与原 P1-1 同类过度推迟，域限周期 1。FIX 交接曾把 EMA(1) 保守取 p 记为裁决口径，但 §6.2 递推在周期 1 时先验状态权重为零，窗口语义要求收紧（EMA1 depStart=k、RSI1 depStart=k-1 的根索引）。

**[P1] N4 偏移跨界年份导出/Worker 复验失败** — §6.1/§7.1/§7.3 — `validate.ts:85-86`（TIME_RE 四位年）、`json.ts:62-63`（isoFromMs）、`protocol.ts:93-103` — 复现：`0000-01-01T00:30+01:00` 校验通过（ms=-62167221000000），导出为 `-000001-12-31T23:30:00Z`，再导入 INVALID_TIME，且 `executeAnalysis` 复验拒绝——合法输入经 UI/Worker 路径无法分析。`9999-12-31T23:00-02:00`（→年份 10000）同病。影响：UTC 年份 <0 或 >9999 的合法偏移时间戳整类不可用。

**[P1] N5 子指标绕过父指标 minHistoryBars 稳定门槛** — §6.3/§6.5 — `availability.ts:213-220,275-287`、`analyze.ts:218-222` — 复现：父 SMA2 minHist=5（usable=4），子 SMA1(父) 为唯一必需指标：子 usable=1，signal=1，lost=1——策略在父声明「真正允许使用」时间（§6.3）前 3 根使用其值。影响：声明的启动要求（如 Freqtrade 式 400-bar）可被恒等包装绕过，预热损失被低报，正是本产品要测量的量。§6.5 字面公式只对必需指标取 max，未写传播规则；按 §6.3「真正允许使用」语义，子可用性应以父 usableIndex 为有效首值点传播（stable-fdi = 父 usable + 子 offset）。

**[P1] N6 文档化单参 exportReport 输出必填字段为 null** — §7.2/§7.3 — `types.ts:139-153`（WarmupReport 无 baseSeriesId/evaluation）、`json.ts:202-216`、`io.test.ts:362-368` — 复现：`exportReport(analyzeWarmup(buildWmA()))`（§7.2 文档签名）输出 `baseSeriesId:null, evaluation:null`，违反 §7.3「至少包含」；测试显式钉死该结果。UI 传第二参故界面导出正确。影响：按文档 API 调用的消费者得到不合规报告。

**[P1] N7 指标编辑器不能新建指标或改 kind/输入** — §4.1 步骤 4 — `DataPanel.tsx:25,286-306,528-578` — 编辑器仅 period/minHistoryBars/必需成员（文件头注释自述）；§4.1 要求「在指标节点编辑器中选择指标类型、周期、输入字段或同周期上游指标」，且主流程含添加指标。用户只能重导入声明完成配置。E2E 编辑用例只改既有 period（`warmupmap.spec.ts:299-304`）。

**[P1] N8 最大合法工作量堆溢出崩溃** — §7.2/§9.3/§11 — `availability.ts:201-251,309-315`（保留全部节点值数组）— 复现：200,000 bar × 256 个 SMA(10000)：`--max-old-space-size=1650` 下 OOM abort（exit 134）；64 节点时 heap 755 MiB/RSS 983 MiB。输入在两个已发布结构上限（200k bar/256 指标）内，却无报告、无结构化错误。修复方向：值数组按下游需求释放（叶子不保留）、或对 V×n 设资源预算并结构化拒绝。

### P2（12 项新 + 1 项已知未关闭）

**[P2] N9 主线程回退阻塞 UI 且取消失效、横幅误述** — §4.3 — `App.tsx:169-192`（同步 executeAnalysis）、`App.tsx:429-448`（横幅称「界面保持可操作」）— Worker 不可用时回退同步执行占满事件循环，Cancel 点击无法被服务，横幅仍宣称可操作。Codex 评 P1；协调员降 P2：正常 Worker 路径合规，缺陷限降级路径且时长有界，无数字错误。

**[P2] N10 链式 minHistoryBars 校验口径与报告口径不一致** — §6.3/§7.3 — `validate.ts:345-361`（按节点自身公式校验）、`availability.ts:253-268`（根坐标报告）— SMA10(SMA20) 声明 minHist=10 通过校验（自身公式 10），报告 req=29、usable=28、policy=USER_DECLARED_MIN_HISTORY；§6.3「小于公式要求校验失败」在根坐标下未执行。数值无害（max 被 fdi 主导、声明实际惰性），但 policy 标签误导。Codex 评 P1；FIX 已在 INPUT_CONTRACT 记录双口径，协调员降 P2。

**[P2] N11 指标 input 畸形字段被静默归一化接受** — §7.1/§11 — `validate.ts:374-403` — `type:"ema"`（带 seriesId）、缺 type、node 引用带多余 `field:"high"` 均校验通过：`wantsField/wantsNode` 按字段存在性判别，type 值从不校验、多余键被忽略。归一化无歧义、无数字错误，但 §7.1 判别联合严格性不成立，spec-matrix 未覆盖。Codex 评 P1，协调员降 P2。

**[P2] N12 字节上限拒绝模式合法文档** — §7.1/§11 — `validate.ts:49-65` — 1-bar 合法文档加尾随空白至 128 MiB 通过、+1 空格被拒；§7.1 未给文本大小上限，「无合法输入被拒」注释不成立。现实最大合法文档约 85 MiB 不受影响。Codex 评 P1，协调员降 P2（病态编码域；上限本身已在 INPUT_CONTRACT 记录为实现边界）。

**[P2] N13 CSV 声明粘贴路径无大小守卫** — §7.1/计划 §9.3 — `DataPanel.tsx:239`（`JSON.parse(declarations)` 无预检）— 声明 textarea 粘贴超限文本时主线程全量解析后才可能报错，与文件路径守卫不一致。

**[P2] N14 校验错误路径指向错误指标** — §4.3/FR-01 — `validate.ts:316-343,403-443` — 复现：指标[0] 合法、[1] period=0、[2] 缺失引用：两条错误都指向 `indicators[1]`（第二遍按过滤后列表索引）。逐项错误把用户引向错误声明。

**[P2] N15 时间轴预热阴影与损失计数不一致** — §4.2/§6.7 — `Timeline.tsx:220-223` — 阴影取 [eval.start, signal.closeAt)，含信号 bar 自身区间：2 bar/SMA1 时 lost=0 却阴影首 bar；无信号时（lost=全部）阴影为 null。图形与报告计数矛盾。

**[P2] N16 UI 混淆「无信号」与「无执行」** — §4.2/§6.6 — `Timeline.tsx:287-307`、`LossMap.tsx:174-181`、`DependencyGraph.tsx:244-253` — WM-F3（无信号）的时间轴/损失图文案称「信号 bar 已存在」；WM-F2（Gate 已生效、有信号、仅缺执行）的依赖图把 Gate 涂 blocked。三视图对失败步骤说法不一致。

**[P2] N17 损失图聚合列以中点段标整列** — §4.2/§6.7 — `LossMap.tsx:97-123`（`segmentAt(mid)`）— 520 bar/SMA200 时覆盖 198–199 的列整列标 lost，而 199 是信号 bar。列级分类与报告矛盾（文本计数仍取报告）。

**[P2] N18 WM-B 夹具移动评估窗口** — §8.2/§11 — `synthetic.ts:164-172` — §8.2 要求「增加 100 个 daily 预热 bars，评估窗口不变」；夹具建 360 session 并把窗口移到 session 100 起（WM-A 窗口 2026-01-05 起，WM-B 2026-05-25 起）。lost=0 数值巧合一致，但冻结对照（同窗口加预热）未被门禁验证。

**[P2] N19 离线门禁同源判定用前缀匹配** — §10/§11 — `offline.spec.ts:24-28` — `url.startsWith(origin)` 使 `http://127.0.0.1:41730/x` 被判同源于 `http://127.0.0.1:4173`；外部集为空断言在错误谓词下可假绿。源码扫描确认应用本身无外部请求，属门禁定义弱于规格（P031 类）。

**[P2] N20（N2 附带）溢出时 requiredHistoryBars 低报** — §6.3/§7.3 — `availability.ts:253-275` — 子节点 usable=1025 时 req=4；闭式需求与实际首个有限值需求脱钩。随 N2 一并修复。

**[P2] 已知未关闭：verify_release 仍为结构检查** — 计划 §12.2 — `scripts/verify_release.mjs:8-71` — 首轮 P2-3，T013/T014 扩展未落地（复核仍 T001 minimal 版）。

### P3（2 项新 + 2 项已知未关闭）

**[P3] P3-1 -0 round-trip 变 +0** — §7.1 — `json.ts:120-124` — close=-0 导出再导入 Object.is 改变；数值零影响。Codex 评 P2，协调员降 P3。

**[P3] P3-2 拓扑排序物化二次祖先列表** — §6.4（要求 O(V+E)）— `graph.ts:422` — 每节点复制祖先数组，256 链共 32,640 条目；上限有界。

**[P3] 已知未关闭：THIRD_PARTY_NOTICES 不全** — §10 — 仍漏 `@types/node`、`@vitest/coverage-v8`、`scheduler`（首轮 P3-1，T013 关门前补）。

**[P3] 已知未关闭：benchmark FR-12 措辞夸大** — §9.3/FR-12 — `benchmark.mjs:139-146` — 核心门禁口径正确；「end-to-end reading is closed」缺浏览器管线 p95 与 Worker 传输。

## 3. 已核实正确（复扫无新发现区域）

- 核心数学（§6.2）：普通有限数据下 SMA 完整窗口、EMA SMA-seed 与 2/(N+1)、RSI Wilder 与平盘 50、链式首定义（SMA20→SMA10=28、RSI14(SMA20)=33）均与手算一致。
- 时间与损失（§6.3/§6.5–§6.7）：Gate 取必需 firstUsableAt max；信号/执行全序列搜索（校验保证 bar 严格递增不重叠，执行不可能早于信号）；N_eval 按 openAt∈[start,end)、N_lost 按 closeAt<signal.closeAt；部分窗口/空窗口/末 bar 信号计数实测正确（`t012r-probes-r2.ts` Q3/Q4）。
- WM-A 独立复算：260×13=3,380；日线 SMA100 于 session 99 收盘首次有效；signal=99×13+12=1,299；lost=1,299；1,299/3,380=38.43%；exec=1,300、lag=1。生产与 oracle_outputs.json 逐项一致。WM-C/D/E/F 抽查一致（WM-B 见 N18）。
- 校验与图（§6.4/§7.1）：环 CYCLE_DETECTED、缺失引用、重复 ID、空 Gate、跨周期声明、bar 顺序/重叠、availableAt 默认 closeAt、结构上限拒绝不截断均实测（Q2）；digest 时区拼写不变（Q1 双拼写同 digest `51e75b20…`）；CSV 严格数字/未知列/重复列/空 available_at 正确（Q5 修正版）；报告字段齐全、rate 原始分数、导出确定性（Q6）；确定性与输入不变更（Q7）；多周期 daily Gate 落点正确（Q8）。
- Worker/UI 数字：Worker 与回退共用 `executeAnalysis`；UI 全部数字取自 report 对象、百分比仅展示格式化（源码核对）；隐私 grep 零命中（无 fetch/XHR/WebSocket/存储 API/外部 URL）。
- 门禁定义：Oracle 仅 import 类型、窗口 max 独立线性实现；属性测试断言窗口不变量与计数谓词；离线门禁真实断言外部集为空（谓词缺陷见 N19）；性能门禁 30 次计时+p95+原始数据落盘。共享约定 C-RSI-CONST/C-LOSS-NOSIGNAL/C-STATUS-NOSIGNAL/C-USABLE-OOR/C-EXEC-SCOPE 逐条对规格无误；C-AVAIL-WINDOWMAX 的成立条件（值只依赖窗口）被 N1 在边缘域打破。

## 4. 裁定汇总

四项 FIX 的原缺陷全部关闭，WM-A..F 真值除预期字段外不变，319 测试全绿。但复审在溢出/极端量级/周期-1/跨界年份/稳定性传播/文档 API/编辑器/资源上限等域确认 8 项 P1：其中 N2（溢出错误状态）、N5（稳定门槛可绕过）直接损害核心输出可信度，N4 使一类合法输入不可分析，N8 使上限内输入崩溃。建议 T013 前先开 FIX-T012-R 处理 P1 八项（N1 精确求和、N2 溢出守卫与连续性、N3 周期-1 窗口、N4 扩展年份往返、N5 稳定传播、N6 报告字段、N7 编辑器、N8 资源预算），P2 随 T013 一并处置。

VERDICT: P0=0 P1=8 P2=13 P3=4
