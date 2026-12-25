import { defineConfig, type UserConfig } from "tsdown";

export function createPackageBuildConfig(overrides?: Partial<UserConfig>): UserConfig {
  return defineConfig({
    entry: ["./src/index.ts"],
    format: ["esm"],
    fixedExtension: false,
    dts: { isolatedDeclarations: true },
    clean: true,
    sourcemap: true,
    target: "es2023",
    ...overrides,
  }) as UserConfig;
}
