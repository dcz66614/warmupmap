# Environment Record — P051-T001

Collected on the construction VM on 2026-12-14 (GMT). Raw command output is
preserved in the T001 handoff logs (`env_raw.txt`, `versions_raw.txt`).

## Operating system and hardware

| Item | Value |
|---|---|
| `uname -a` | `Linux htch-runtime 7.0.0-56-generic #1 SMP PREEMPT_DYNAMIC Mon Dec  7 13:13:59 UTC 2026 x86_64 x86_64 x86_64 GNU/Linux` |
| Platform / arch | `linux x64` (`node -p "process.platform + ' ' + process.arch"`) |
| CPU | AMD EPYC 9D25 126-Core Processor (KVM hypervisor), 4 CPUs online (`nproc` = 4) |
| Memory | 7.8 GiB total (`free -h`: 5.5 GiB used, 2.3 GiB available at collection time) |
| Disk | `/dev/mapper/rv` 150G total, 53G available (64% used) |
| Working directory | `/home/hatch/workspace/p051-establishment/P051-WarmupMap` |

## Toolchain (measured, then frozen in `package-lock.json`)

| Tool | Version |
|---|---|
| Node.js | v24.22.1 |
| npm | 10.9.4 |
| Git | 2.43.0 |
| React / React DOM | 19.3.1 |
| TypeScript | 5.9.3 |
| Vite | 7.3.8 |
| @vitejs/plugin-react | 4.7.0 |
| Vitest | 3.2.7 |
| @playwright/test | 1.66.0 |
| @types/react / @types/react-dom | 19.3.4 / 19.3.0 |

All dependencies are locked in `package-lock.json`; acceptance uses `npm ci`.

## Browser / Playwright

- Pre-existing browser cache before T001: `chromium_headless_shell-1259`
  and `ffmpeg-1013` under `~/.cache/ms-playwright/`.
- No system `chromium` / `google-chrome` binary on PATH (`which` exit 1).
- `npx playwright install chromium`: exit 0 — Chrome for Testing
  160.0.8195.19 (playwright chromium v1259) downloaded to
  `~/.cache/ms-playwright/chromium-1259` (206.2 MiB). Full log in the T001
  handoff (`versions_raw.txt`).

## Platform coverage

- Linux (this VM): tested — all T001 gates run here.
- Windows: **NOT_TESTED**. No Windows run has been performed; nothing in
  this record should be read as Windows verification.
- macOS: **NOT_TESTED**.
