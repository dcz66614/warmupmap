# P051 WarmupMap — FIX-T017 修复确认

- 日期：2026-12-16
- 背景：终审 R3（Gemini 对话版）裁决 EVIDENCE_INCOMPLETE（无代码缺陷）；证据补充轮按其建议补 Codex 第二意见，Codex gpt-6.2-sol 定向复核 FIX-T015 给出 P0=0 P1=1 P2=3 P3=1（全文见 CODEX_SECOND_OPINION_T015.md）。FIX-T017 关闭该 P1 与三项 P2、一项 P3 措辞。
- 范围：发布门禁脚本、RSI 种子缩放、输入校验诊断、Oracle 精度表述。产品数值语义在校验域内不变（parity 见下）。

## P1 关闭：门禁 item 11 裁定谓词锚定

**缺陷**：`scripts/verify_release.mjs` item 11 的裁定正则无行首锚定且取每文件最后匹配，最新审查文件若在真实裁定行之后出现引用零计数裁定的散文，门禁误读为零计数而假绿；git 时间解析未判 status，非 Git 目录下排序退化（Gemini R3 登记的同 item P3）。

**修复**：谓词抽为纯函数模块 `scripts/verdict_gate.mjs`（`parseAnchoredVerdict` / `recencyFromGitResult` / `selectLatestVerdict` / `verdictGateProblems`），verify_release 与回归测试共同 import：
- 裁定正则改为行首锚定 `/^VERDICT:\s*P0=(\d+)\s+P1=(\d+)(?:\s+P2=(\d+))?(?:\s+P3=(\d+))?/gm`，仅行首裁定行计入，行中散文引用永不匹配；
- 每文件取最后一个锚定裁定行；git 时间仅在探针 status===0 且输出为纯整数时采用，否则回退文件 mtime；
- 无任何锚定裁定行 → 门禁 FAIL（fail-closed）；
- item 11 辅助检查新增：锚定谓词存在、变异探针日志含 FAIL/correct 证据、FIX-T017 回归测试在盘。

**变异证据**：`scripts/item11_mutation_probe.mjs` 以旧谓词与锚定谓词同跑四例（散文后置、干净裁定、仅散文、无散文的开放 P1），输出归档 `evidence/tests/fix-t017/item11-mutation.log`：旧谓词在散文后置与仅散文两例假绿（2/4），锚定谓词 4/4 正确。`tests/core/fix-t017.test.ts` 内嵌旧正则同断言（旧谓词对散文后置例返回 PASS、锚定谓词返回 FAIL），并覆盖 recency 回退（git 失败/非数字输出/空输出 → mtime）与最新选择排序（recency 优先、路径平局裁决、null 裁定忽略）。

## P2 关闭（三项）

1. **RSI 种子溢出（程序化域）**：`scaleChange` 下缩放循环原含 `scaleExp > 0` 条件，scaleExp=0 时 1e308 级 gain 不缩放、种子和溢出 Infinity，RSI 误报 100。修复去掉该条件（有限 gain < 2^1024，scaleExp ≥ −512 即足，缩放后每项 ≤ 2^512）；非有限 change（相反极值之差）由有限性守卫跳过缩放、交有限结果防线处理，不死循环。回归：Codex 例 [0, 1e308, 0, 1e308, 5e307] 的 RSI(4) = 57.142857…（与 Oracle 差 ≤1e-9，修复前 100）；种子后 1e308 gain 饱和 100；相反极值序列输出全有限或 null、无 NaN。校验域数值不变：parity groups=326、comparisons=79,317、maxAbsErr=1.421e-13（与修复前逐字一致）。
2. **标签拒绝一致性**：`input.type` 长度检查前移到判别比较之前；schema/kind/field/strategy timings 超限时只报 LABEL_TOO_LONG 并跳过后续 mismatch/enum/timing/unsupported 诊断；field 输入的超限 stray nodeId 与 node 输入的超限 stray seriesId/field 先报 LABEL_TOO_LONG；全部诊断改走有界预览（字符串截 64 字符+总长标注、其它 JSON 值截 80 序列化字符），超限值不再全文序列化进错误载荷。回归测试硬编码 128/64/256 边界逐分支断言错误码集合与消息有界性；短值诊断保持原样引用（如 `"bogus"`）。
3. **Oracle 精度表述**：Oracle 为 4096 位尾数上限的有界精度 BigInt 算术（每步相对误差 < 2^-4000），非无界精确有理算术。已更正 `tests/oracle/oracle.ts` 头注释、节标题与 docstring、`src/core/indicators.ts` parity 注释、`docs/KNOWN_LIMITATIONS.md` 两处表述；Oracle 数学未改，parity 数值不变。`docs/INPUT_CONTRACT.md` 中指 R4 小规模精确分数测量的表述属实，未改。历史审查记录不改写，本确认即更正登记。

## P3 处置

- 文档措辞「holds its exact ratio indefinitely」→「holds its ratio within floating-point tolerance indefinitely」（KNOWN_LIMITATIONS 与 indicators.ts 注释同步）；次正规常数「preserved exactly」属实保留。
- 剩余 P3 两项维持登记（F1 残差、F8 计数保守性，见 FIX_T016_CONFIRMATION 与 KNOWN_LIMITATIONS）；verify item 14 仅查就绪度维持 R2 非阻断登记。

## 全量门禁（FIX-T017 代码，2026-12-16）

- typecheck exit 0；`npm run test` 440 passed（18 文件，含 fix-t017 新增 21 项）；Oracle parity groups=326、comparisons=79,317、maxAbsErr=1.421e-13、maxRelErr=6.994e-15；
- build exit 0（44 modules）；E2E 22 passed；memory:gate 7/7 PASS（--max-old-space-size=512）；
- 性能在 T017 代码上重测（30 次/档）：large-50k wall p95 789.80 ms（目标 2000）、medium-10k wall p95 182.49 ms（目标 500），均 PASS，`evidence/performance.json` 与 `evidence/PERFORMANCE_REPORT.md` 已更新；
- item11 变异探针 exit 0（旧谓词假绿 2/4、锚定谓词 4/4 正确）。

VERDICT: P0=0 P1=0 P2=0 P3=2
