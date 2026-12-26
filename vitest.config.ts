import { defineConfig } from "vitest/config";
import { sharedCoverageThresholds, sharedVitestTestConfig } from "./vitest.shared.ts";

export default defineConfig({
  test: {
    ...sharedVitestTestConfig,
    projects: [
      {
        test: {
          ...sharedVitestTestConfig,
          name: "node-packages",
          environment: "node",
          include: [
            "packages/{reconciler,core,sqlite,testing}/test/**/*.test.ts",
            "examples/desktop-doc-workspace/test/**/*.test.ts",
            "examples/readme-snippets/test/**/*.test.ts",
          ],
          benchmark: {
            include: ["packages/*/test/**/*.bench.ts"],
          },
          typecheck: {
            enabled: true,
            tsconfig: "./packages/core/tsconfig.test.json",
            include: ["packages/*/test/**/*.test-d.ts"],
          },
        },
      },
      {
        test: {
          ...sharedVitestTestConfig,
          name: "dom-packages",
          environment: "jsdom",
          include: [
            "packages/react/test/**/*.test.{ts,tsx}",
            "examples/virtual-grid-board/test/**/*.test.{ts,tsx}",
            "examples/readme-snippets/test/**/*.test.tsx",
          ],
          benchmark: {
            include: [],
          },
        },
      },
    ],
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts"],
      exclude: ["packages/*/src/types.ts", "packages/*/src/index.ts"],
      thresholds: { ...sharedCoverageThresholds },
    },
  },
});
