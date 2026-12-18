// Re-export shim (P051-T007).
//
// The WM-A..WM-F generators were written here in P051-T003 and migrated
// verbatim to src/fixtures/synthetic.ts in P051-T007, so the shipped
// presets and the Oracle tests share one generation implementation.
// This file only re-exports that module; existing imports from
// "../fixtures/generate" keep working unchanged and resolve to the
// identical functions (asserted in tests/core/io.test.ts).

export * from "../../src/fixtures/synthetic";
