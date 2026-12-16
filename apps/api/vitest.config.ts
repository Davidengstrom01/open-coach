import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["source"] },
  // DB tests share one throwaway database, so run files one at a time.
  test: { include: ["test/**/*.test.ts"], fileParallelism: false },
});
