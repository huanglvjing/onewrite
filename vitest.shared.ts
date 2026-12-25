import type { ViteUserConfig } from "vitest/config";

export const sharedCoverageThresholds = {
  lines: 95,
  branches: 90,
  functions: 95,
  statements: 95,
} as const;

export const sharedVitestTestConfig: NonNullable<ViteUserConfig["test"]> = {
  globals: false,
  passWithNoTests: false,
  restoreMocks: true,
};
