# P051 WarmupMap — FIX-T016 修复确认记录

- 修复对象：FIX-T015 再确认裁定 P0=0/P1=0/P2=1/P3=3（`evidence/reviews/CODEX_RECONFIRMATION.md`，HEAD `2ceeab1`）登记的两项程序化域问题：P2 R1（规范串 token 物化 RangeError）、P3 R2（EMA 稳定式极端量级 null）。
- 修复轮：FIX-T016（本提交）。每项均有 fail-before（旧代码复现日志，`evidence/tests/fix-t016/fail-before-*.log`）与 pass-after（`evidence/tests/fix-t016/pass-after-*.log`、回归测试 `tests/core/fix-t016.test.ts` 12 项）。

## 逐项关闭

**[P2] R1 规范串 token 物化 RangeError — CLOSED。** `src/core/report.ts` 新增流式 JSON 转义发射（`emitJsonString`）：字符串字段逐字符转义（ECMA-262 QuoteJSONString 口径：`\"`/`\\`、短转义 `\b \t \n \f \r`、其余 C0 控制字符 `\u00XX`、孤代理 `\uXXXX`、有效代理对原样通过），未转义段按有界切片发射、转义累积进 8 KiB 有界缓冲后喂入既有流式 SHA-256；规范串不再以逐 token `JSON.stringify` 物化。摘要值逐位不变：WM-A inputSha `30bf02a84973110737135dfba7598cf1c3f18490e23d9d57e73f99c67294c6fe` 钉住断言通过；500k Worker 形状 digest `63a0a6773269d5ff88e7436ac259d4487de007ffc282f4002256e1708b77a960` 与修复前一致（512 MiB 上限子进程）；100 例种子随机输入（标签含控制字符/引号/反斜杠/孤代理/CJK/emoji，close 含 -0/次正规/1e15/指数形）新摘要与修复前参考实现（逐 token JSON.stringify 复刻）逐例一致，且规范字节逐字节一致；全部 C0 控制字符与代理码元逐例对照 `JSON.stringify` 一致。回归形状：96 MiB 控制字符（`\u0001`）timeframe 程序化 `analyzeWarmup` 在 `--max-old-space-size=512` 下完成 READY（修复前 `RangeError: Invalid string length`，exit 1，栈见 fail-before 日志），其摘要与探针内 node:crypto 分块独立计算的期望摘要一致（`0eaf601b…`，digestOk=true）。`docs/INPUT_CONTRACT.md` 摘要瞬时表述恢复无条件准确（任意输入规模与标签内容下 <64 KiB）；`docs/KNOWN_LIMITATIONS.md` 对应登记节改为已修记录。

**[P3] R2 EMA 稳定式极端量级 null — CLOSED。** `src/core/indicators.ts` `computeEMA` 加两道溢出守卫：① 递推差 `x - ema` 非有限时回退直接式 `alpha*x + (1-alpha)*ema`（两乘积与和均在操作数量级内，凸组合有限）；② 种子补偿和溢出为非有限时回退最大量级缩放均值（视图随机访问重扫前 period 个有效输入，缩放值在 [-1,1] 内补偿求和后乘回）——旧代码在 `[1.7e308, 1.7e308, -1.7e308]` 上种子和即溢出为 NaN、三点全 null（fail-before 日志），仅修递推不足以关闭，故种子守卫为必需项。修复后 EMA(2) 该序列 = `[null, 1.7e308, -5.666666666666665e307]`，与直接式期望逐位一致；EMA(3) 种子溢出链与 EMA(1) 异号极端恒等均有限。校验域行为不变：|close| ≤ 1e15 时差恒有限、种子和远离溢出，两守卫不可触发——回归断言在指数混合随机序列上递推步与未守卫稳定式逐位一致（自生产种子值起），且与精确有理 Oracle 的 parity（混合 1e-9 容差、null 图样精确）不变；次正规常数保持（FIX-T015 N1）回归仍过。`docs/KNOWN_LIMITATIONS.md` 对应登记节改为已修记录。

## 门禁

修复后全量复跑：typecheck exit 0；test 419/419（17 文件；407 既有 + 12 新增，parity groups=326 不变）；build exit 0；e2e 22/22；memory:gate 7/7；verify:release 14/14 见重新冻结的证据提交与 TEST_EVIDENCE_INDEX。测试基础设施加固（断言不变）：新增 96 MiB 子进程形状后，并行 worker 争抢使多个 CPU 重测试在 5s 默认超时下随机超时、且子进程同步等待阻塞 worker 事件循环触发 Vitest RPC 心跳超时；`vite.config.ts` 改全局 testTimeout 120s + 串行文件执行（maxWorkers 1），堆上限子进程改异步 spawn，个别重测试加显式超时。既有 N2 断言一处按 R2 新契约更新（EMA 种子溢出形状现返回有限真值 1e308，SMA/RSI 的非有限→null 防线不变）。

## P2/P3 登记（不阻塞，维持）

- F1 残差：SMA 窗口值在指数混合数据上保留历史尺度界内（约 0.5 ulp@历史尺度）的绝对残差，登记于 INPUT_CONTRACT 数字注记与 KNOWN_LIMITATIONS；报告字段不受影响。维持登记。
- F8 计数保守性：运行时 cap 按累计创建 runs 计数，会拒绝个别预算内可完成的程序化形状；校验合法输入永不触 cap。维持登记。

VERDICT: P0=0 P1=0 P2=0 P3=2
