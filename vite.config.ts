import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    environment: "node",
    // FIX-T016 test-infra hardening: several CPU-heavy suites
    // (Oracle parity sweeps, hole-dense working-set shapes,
    // 512 MiB heap-cap subprocess shapes) sit near the 5s
    // default timeout and fail spuriously under parallel-worker
    // contention on small CI/VM cores. A generous global
    // timeout plus a worker cap keeps the suite deterministic;
    // no assertion is weakened (subprocess tests keep their
    // own explicit timeouts).
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // Serial file execution: the heap-cap subprocess shapes
    // saturate every core, and parallel workers then starve
    // each other's RPC heartbeat (vitest-worker onTaskUpdate
    // timeouts) even when every test passes.
    maxWorkers: 1,
  },
});
