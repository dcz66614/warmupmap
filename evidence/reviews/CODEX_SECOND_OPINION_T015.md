# P051 WarmupMap — Codex 第二意见（FIX-T015 定向复核）

- 日期：2026-12-16（R3 证据补充轮，Gemini R3 裁决 NON_BLOCKING 建议项）
- 模型：Codex gpt-6.2-sol（codex-0.177.3，CODEX_HOME=~/.codex-acct2，exec --approve-for-me，提示词经 stdin 传入，exit 0）
- 审查对象：干净副本 @ source_commit `58a18cb54546221e15c61d96c7f008ae9d3d8c95`；范围为 FIX-T015 声称关闭的四项 P1（F2 RSI 定标、F3 流式摘要、F3①/N2 标签上限、N3 门禁 item 11）加 P2 F6，要求逐项读源码核实并给 VERDICT 行。
- 提示词全文：refreeze-work/r3-supplement/codex_t015_prompt.txt；原始输出：codex_t015_output.txt（268,472 B，含工具轨迹；下文为最终意见原文逐字转录，文件链接为副本路径）。

## Codex 最终意见原文

## 1. F2 — RSI Wilder average underflow · PARTIAL

**The reported underflow is fixed.** `computeRSI` keeps both seed sums and Wilder averages on a common scale. `renormalize` multiplies both by `2^512` when their positive maximum falls below `2^-900`. `scaleChange` reduces the scale before a large incoming change and returns early for zero changes. I verified that the 100,000-step tails held RSI(2) at 100 and RSI(5) within `3.7e-13` of 75. The regression tests check the old failure indices, the subnormal seed, long tails, and a price move after a long tail. [indicators.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/src/core/indicators.ts:469) · [fix-t015.test.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/tests/core/fix-t015.test.ts:131)

- **P2 — Oracle precision.** `oracleRSI` and `oracleEMA` use independent BigInt arithmetic and decode finite doubles exactly. The recurrence uses a 4,096-bit mantissa, though. `normalizeRational` rounds at that cap and `divideRational` uses integer division, so the implementation is a high-precision approximation rather than exact rational arithmetic. The fixture assertions verify independence from the original float underflow. [oracle.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/tests/oracle/oracle.ts:174) · [oracle.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/tests/oracle/oracle.ts:273)
- **P2 — Programmatic seed overflow.** `scaleChange` only scales down while `scaleExp > 0`. With finite closes above the validation limit, a seed sum can overflow and still yield a plausible finite RSI. I reproduced RSI(4) returning 100 for `[0, 1e308, 0, 1e308, 5e307]`, where the BigInt oracle returns about 57.14. [indicators.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/src/core/indicators.ts:496)
- **P3 — Documentation.** The limitations document says a flat tail holds its ratio exactly. The RSI(5) regression and the independent run show small floating-point drift within tolerance. [KNOWN_LIMITATIONS.md](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/docs/KNOWN_LIMITATIONS.md:101)

## 2. F3 — Digest transient memory · CLOSED

`computeInputDigest` streams canonical tokens through `Utf8EncoderStream` into incremental `Sha256`. `emitJsonString` also escapes individual labels in bounded chunks. `analyzeWarmup` memoizes the digest on first use and checks the working-set budget before requesting it on the graph-valid path, including the over-budget return. `executeAnalysis` clears `raw` immediately after validation, before yielding and starting analysis. [report.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/src/core/report.ts:91) · [report.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/src/core/report.ts:353) · [report.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/src/core/report.ts:501) · [analyze.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/src/core/analyze.ts:166) · [protocol.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/src/worker/protocol.ts:124)

Both shipped probes exited zero and reported `READY` under `--max-old-space-size=512`, including the 500,000-bar worker pipeline and the 64 MiB programmatic label. The tests require both exit zero and `READY`, compare SHA-256 against `node:crypto`, and pin the WM-A digest. Budget-check ordering and release of the raw reference are verified by source inspection. [fix-t015.test.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/tests/core/fix-t015.test.ts:256)

## 3. F3①/N2 — Unbounded label lengths · PARTIAL

`validateInput` sets the three limits to 128, 64, and 256 UTF-16 code units. It rejects oversized values in each recognized field of an otherwise well-formed input before accepting them into the parsed model. ID references on their expected branches are capped before lookup. The original path that admitted a huge timeframe label is closed. [validate.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/src/core/validate.ts:40) · [validate.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/src/core/validate.ts:217)

**P2 — Rejection is inconsistent on malformed inputs.** The discriminator comparison runs before its length check. An oversized `input.type` then produces both `LABEL_TOO_LONG` and `INVALID_TYPE`, with the second error serializing the full value. Schema, field, and timing diagnostics also serialize oversized values after recording the length error. An oversized `nodeId` on a field input returns only `UNSUPPORTED_FIELD`. I confirmed both discriminator cases in memory. The regressions assert `LABEL_TOO_LONG` and paths for representative fields and successful analysis at the caps, but miss these branches and derive their boundary values from the same `LIMITS` object. [validate.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/src/core/validate.ts:233) · [validate.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/src/core/validate.ts:481) · [validate.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/src/core/validate.ts:652) · [fix-t015.test.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/tests/core/fix-t015.test.ts:358)

## 4. N3 — Release-gate item 11 false green · NOT CLOSED

**P1 — A prose quotation can override the latest review’s verdict.** Item 11 scans review Markdown files, takes the final regex match per file, sorts by last commit time or file mtime, and requires `P0=0` and `P1=0` on the selected match. The regex is unanchored, so it accepts embedded text as a verdict. I ran the actual item callback in memory. The checkout passed, changing the latest verdict to `P1=1` failed, and adding a later prose quotation of a zero-count verdict made it pass again. [verify_release.mjs](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/scripts/verify_release.mjs:457)

`fix-t015.test.ts` has no item 11 test. The mutation log records the expected failure for the historical `P1=4` verdict alongside other failed item 11 checks. The live gate checks for the presence of `[FAIL] 11.` in that log. Neither check covers the prose case. [item11-mutation.log](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/evidence/tests/fix-t015/item11-mutation.log:17) · [verify_release.mjs](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/scripts/verify_release.mjs:519)

## 5. F6 — Programmatic timestamp `RangeError` · CLOSED

`isoFromMs` uses `Number.isInteger` to reject fractional and non-finite epochs as `INVALID_TIME`. It rejects an invalid `Date` or a UTC year outside `0000–9999` as `YEAR_OUT_OF_RANGE` before `toISOString()`. `executeAnalysis` returns the structured code to its caller. The regressions check the error class and exact codes at the formatter and worker boundaries, and check the class at report export. My direct checks also verified that years `0000` and `9999` format successfully and the immediately adjacent out-of-range instants are rejected. [json.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/src/io/json.ts:99) · [protocol.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/src/worker/protocol.ts:129) · [fix-t015.test.ts](/home/hatch/workspace/p051-establishment/refreeze-work/r3-clean-copy/tests/core/fix-t015.test.ts:438)

VERDICT: P0=0 P1=1 P2=3 P3=1

## 主聊补充核实（P1 机理）

协调员独立核对 `scripts/verify_release.mjs:467`：item 11 的裁定正则为 `/VERDICT:\s*P0=(\d+)\s+P1=(\d+)(?:\s+P2=(\d+))?(?:\s+P3=(\d+))?/g`，无行首锚定（无 `^`/`m` 标志），且取每文件最后一个匹配。Codex 的内存实测（原样 PASS / 最新裁定改 P1=1 后 FAIL / 再在裁定行之后追加一句引用零计数裁定的散文后恢复 PASS）与该机理一致：最新审查文件若在真实裁定行之后出现引用 `VERDICT: P0=0 P1=0` 的散文，门禁将误读为零计数。该 P1 位于发布门禁脚本（非产品运行时代码），修复方向：正则行首锚定（`^VERDICT:` + `m` 标志）并补 item 11 回归测试（含散文后置用例）；Gemini R3 另登记同 item 的非 Git 目录排序退化 P3（gitTime 未判 status===0），可同轮修复。修复将改变冻结源码，须走 FIX-T017 + 重冻结后方可送 R4；本补充轮按派工约束未修改冻结源码。
