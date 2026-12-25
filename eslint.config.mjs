import tseslint from "typescript-eslint";
import boundaries from "eslint-plugin-boundaries";
import importX from "eslint-plugin-import-x";
import { createTypeScriptImportResolver } from "eslint-import-resolver-typescript";

const isDevMode = process.env.ONEWRITE_LINT_MODE === "dev";

const L0_FILES = ["types.ts", "errors.ts", "env.ts", "config.ts", "context.ts"];
const L1_FILES = [
  "codec.ts",
  "hash.ts",
  "tarjan.ts",
  "ring-buffer.ts",
  "coalescer.ts",
  "singleflight.ts",
  "resource.ts",
  "journal.ts",
  "idempotency-store.ts",
  "fake-clock.ts",
  "field-machine.ts",
  "entity-coordinator.ts",
  "watermark.ts",
  "use-synced-field.ts",
  "use-stream-invalidation.ts",
  "use-reconciler-summary.ts",
  "use-unsaved-guard.ts",
];
const L2_FILES = [
  "mutator.ts",
  "rules.ts",
  "action.ts",
  "driver.ts",
  "sqlite-auditor.ts",
  "catalog-verifier.ts",
  "eslint-boundary-rule.ts",
  "store.ts",
];
const L3_FILES = ["onewrite.ts", "index.ts"];

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/coverage/**",
      "**/.changeset/**",
    ],
  },
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx,mts,mjs}"],
    plugins: {
      boundaries,
      "import-x": importX,
    },
    settings: {
      "import-x/resolver-next": [
        createTypeScriptImportResolver({
          alwaysTryTypes: true,
          noWarnOnMultipleProjects: true,
          project: [
            "./tsconfig.base.json",
            "./packages/*/tsconfig.test.json",
            "./examples/*/tsconfig.json",
          ],
        }),
      ],
      "boundaries/include": ["packages/*/src/**/*.ts"],
      "boundaries/elements": [
        { type: "pkg", pattern: "packages/*", capture: ["pkgName"] },
      ],
      "boundaries/files": [
        { pattern: L0_FILES.map((f) => `packages/*/src/${f}`), category: "L0" },
        { pattern: L1_FILES.map((f) => `packages/*/src/${f}`), category: "L1" },
        { pattern: L2_FILES.map((f) => `packages/*/src/${f}`), category: "L2" },
        { pattern: L3_FILES.map((f) => `packages/*/src/${f}`), category: "L3" },
      ],
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-namespace": ["error", { allowDeclarations: true }],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "import-x/no-cycle": ["error", { maxDepth: Infinity }],
      "boundaries/dependencies": [
        "error",
        {
          default: "allow",
          policies: [
            {
              from: { element: { type: "pkg" }, file: { categories: "L0" } },
              disallow: [
                {
                  to: {
                    element: { type: "pkg", captured: { pkgName: "{{ from.element.captured.pkgName }}" } },
                    file: { categories: ["L1", "L2", "L3"] },
                  },
                },
              ],
            },
            {
              from: { element: { type: "pkg" }, file: { categories: "L1" } },
              disallow: [
                {
                  to: {
                    element: { type: "pkg", captured: { pkgName: "{{ from.element.captured.pkgName }}" } },
                    file: { categories: ["L2", "L3"] },
                  },
                },
              ],
            },
            {
              from: { element: { type: "pkg" }, file: { categories: "L2" } },
              disallow: [
                {
                  to: {
                    element: { type: "pkg", captured: { pkgName: "{{ from.element.captured.pkgName }}" } },
                    file: { categories: ["L3"] },
                  },
                },
              ],
            },
          ],
        },
      ],
    },
  },
  // Pure Web Standard guarantee: forbid node:* and Buffer in @onewrite/core & @onewrite/reconciler
  {
    files: [
      "packages/core/src/**/*.ts",
      "packages/reconciler/src/**/*.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["node:*", "fs", "path", "crypto", "events", "util", "buffer", "async_hooks"],
              message: "core 与 reconciler 必须保持纯 Web Standard 零 node:* 内置模块依赖。",
            },
          ],
        },
      ],
      "no-restricted-globals": [
        "error",
        {
          name: "Buffer",
          message: "禁止使用 Node Buffer，请统一使用标准 Uint8Array 与 TextEncoder/TextDecoder。",
        },
      ],
    },
  },
  // Forbid junk filenames or nested barrel index.ts inside src subdirectories
  {
    files: [
      "packages/*/src/**/{utils,helpers,common,shared,misc}.ts",
      "packages/*/src/*/**/index.ts",
    ],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "Program",
          message: "禁止创建杂物桶文件 (utils/helpers/common/shared/misc) 或嵌套中转 index.ts。",
        },
      ],
    },
  },
  // Release-gate strict environment primitive isolation (outside env.ts)
  ...(isDevMode
    ? []
    : [
        {
          files: ["packages/*/src/**/*.ts"],
          ignores: ["packages/*/src/env.ts"],
          rules: {
            "no-console": "error",
            "no-restricted-globals": [
              "error",
              { name: "setTimeout", message: "请通过 src/env.ts 的 RuntimeEnvironment 调用定时器。" },
              { name: "clearTimeout", message: "请通过 src/env.ts 的 RuntimeEnvironment 清理定时器。" },
              { name: "setInterval", message: "禁止在库内使用裸 setInterval，请通过 env.ts 注入。" },
              { name: "clearInterval", message: "请通过 src/env.ts 注入。" },
              { name: "queueMicrotask", message: "请通过 src/env.ts 的 RuntimeEnvironment 调度微任务。" },
            ],
            "no-restricted-properties": [
              "error",
              { object: "Date", property: "now", message: "请通过 src/env.ts 的 env.now() 获取时间戳。" },
              { object: "performance", property: "now", message: "请通过 src/env.ts 的 env.hrNow() 获取高精度计时。" },
              { object: "Math", property: "random", message: "请通过 src/env.ts 的 env.randomUUID() 生成随机标识。" },
              { object: "crypto", property: "randomUUID", message: "请通过 src/env.ts 的 env.randomUUID() 获取 UUID。" },
            ],
          },
        },
        {
          files: ["packages/*/src/**/*.ts"],
          ignores: [
            "packages/*/src/config.ts",
            "packages/*/src/types.ts",
            "packages/*/src/codec.ts",
            "packages/*/src/hash.ts",
          ],
          rules: {
            "@typescript-eslint/no-magic-numbers": [
              "error",
              {
                ignore: [-1, 0, 1, 2],
                ignoreArrayIndexes: true,
                ignoreDefaultValues: false,
                ignoreClassFieldInitialValues: false,
                enforceConst: true,
              },
            ],
          },
        },
      ])
);
