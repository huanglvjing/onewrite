import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, "../../..");

function extractSnippet(relTestFile: string, snippetId: string): string {
  const src = readFileSync(resolve(testDir, relTestFile), "utf8");
  const startTag = `// --- SNIPPET:${snippetId}:START ---`;
  const endTag = `// --- SNIPPET:${snippetId}:END ---`;
  const startIdx = src.indexOf(startTag);
  const endIdx = src.indexOf(endTag);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    throw new Error(`Missing snippet markers ${snippetId} in ${relTestFile}`);
  }
  return src.slice(startIdx + startTag.length, endIdx).trim();
}

function readRepoDoc(relPath: string): string {
  return readFileSync(resolve(repoRoot, relPath), "utf8");
}

describe("Docs-as-Tests verbatim parity across README.md, README.zh-CN.md, and packages/*/README.md", () => {
  it("verifies every Quick Start and Minimal Example code block matches executable tests character-for-character", () => {
    const frontendSnippet = extractSnippet("quickstart-frontend.test.tsx", "QUICKSTART_FRONTEND");
    const backendSnippet = extractSnippet("quickstart-backend.test.ts", "QUICKSTART_BACKEND");
    const reconcilerSnippet = extractSnippet("pkg-reconciler.test.ts", "PKG_RECONCILER");
    const sqliteSnippet = extractSnippet("pkg-sqlite.test.ts", "PKG_SQLITE");
    const testingSnippet = extractSnippet("pkg-testing.test.ts", "PKG_TESTING");

    const rootEn = readRepoDoc("README.md");
    const rootZh = readRepoDoc("README.zh-CN.md");

    expect(rootEn.includes(frontendSnippet)).toBe(true);
    expect(rootEn.includes(backendSnippet)).toBe(true);
    expect(rootZh.includes(frontendSnippet)).toBe(true);
    expect(rootZh.includes(backendSnippet)).toBe(true);

    expect(readRepoDoc("packages/core/README.md").includes(backendSnippet)).toBe(true);
    expect(readRepoDoc("packages/react/README.md").includes(frontendSnippet)).toBe(true);
    expect(readRepoDoc("packages/reconciler/README.md").includes(reconcilerSnippet)).toBe(true);
    expect(readRepoDoc("packages/sqlite/README.md").includes(sqliteSnippet)).toBe(true);
    expect(readRepoDoc("packages/testing/README.md").includes(testingSnippet)).toBe(true);
  });
});
