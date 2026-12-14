// Provide a minimal `window` timer alias in Vitest's Node environment so
// Obsidian's `window.setTimeout` / `window.clearTimeout` calls work in tests.
if (typeof globalThis.window === "undefined") {
  (globalThis as unknown as { window: typeof globalThis }).window = globalThis;
}
