import { defineConfig } from "vitest/config";
import codspeedPlugin from "@codspeed/vitest-plugin";

// Only the benchmarks use vitest; the test suite runs on node:test (see package.json).
export default defineConfig({
  plugins: [codspeedPlugin()],
  test: {
    include: [],
    benchmark: {
      include: ["bench/**/*.bench.mjs"],
    },
  },
});
