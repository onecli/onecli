import { existsSync } from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// Mirrors tsconfig `paths`: the private folder when it is there, else the
// fallback.
const privateDir = existsSync(path.resolve(import.meta.dirname, "src/private"))
  ? "src/private"
  : "src/private-fallback";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@private": path.resolve(import.meta.dirname, privateDir),
      // Mirrors tsconfig `paths` — vite doesn't read those on its own.
      "@dashboard": path.resolve(
        import.meta.dirname,
        "src/app/(dashboard)/_components",
      ),
      "@": path.resolve(import.meta.dirname, "src"),
    },
  },
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
    // The default environment stays `node` — the pure-logic suites depend on
    // it. Component tests opt into the DOM per file with a
    // `// @vitest-environment jsdom` docblock.
    setupFiles: ["src/test/setup.ts"],
  },
});
