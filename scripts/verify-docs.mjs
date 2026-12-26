import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildLlmsFullText } from "./build-llms-full.mjs";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RAW_GITHUB_PREFIX = "https://raw.githubusercontent.com/huanglvjing/onewrite/main/";
const BLOB_GITHUB_PREFIX = "https://github.com/huanglvjing/onewrite/blob/main/";
const TREE_GITHUB_PREFIX = "https://github.com/huanglvjing/onewrite/tree/main/";

function stripFencedCodeBlocks(markdown) {
  return markdown.replace(/^(`{3,4}|~{3,4})[^\n]*\n[\s\S]*?^\1\s*$/gm, "");
}

function stripAllCodeForLinkScan(markdown) {
  return stripFencedCodeBlocks(markdown).replace(/`[^`\n]+`/g, "");
}

function slugifyGfmHeading(rawHeading) {
  const plain = rawHeading
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[*_~]/g, "")
    .trim()
    .toLowerCase();

  return plain.replace(/[^\p{L}\p{N}_\s-]/gu, "").replace(/\s/g, "-");
}

function collectAnchorsForFile(absPath, cache) {
  const cached = cache.get(absPath);
  if (cached) {
    return cached;
  }

  const anchors = new Set(["readme"]);
  if (extname(absPath) !== ".md") {
    cache.set(absPath, anchors);
    return anchors;
  }

  const content = stripFencedCodeBlocks(readFileSync(absPath, "utf8"));
  const slugCounts = new Map();

  for (const match of content.matchAll(/^#{1,6}\s+(.+?)\s*$/gm)) {
    const base = slugifyGfmHeading(match[1]);
    if (base.length === 0) {
      continue;
    }
    const seen = slugCounts.get(base) ?? 0;
    slugCounts.set(base, seen + 1);
    anchors.add(seen === 0 ? base : `${base}-${String(seen)}`);
  }

  for (const idMatch of content.matchAll(/\bid=["']([^"']+)["']/g)) {
    anchors.add(idMatch[1]);
  }

  cache.set(absPath, anchors);
  return anchors;
}

function listMarkdownTargets() {
  const files = [
    "README.md",
    "README.zh-CN.md",
    "AGENTS.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    "CODE_OF_CONDUCT.md",
    "llms.txt",
  ];

  for (const pkg of readdirSync(resolve(rootDir, "packages"))) {
    const readme = `packages/${pkg}/README.md`;
    if (existsSync(resolve(rootDir, readme))) {
      files.push(readme);
    }
  }

  const guideDir = resolve(rootDir, "docs/guide");
  if (existsSync(guideDir)) {
    for (const f of readdirSync(guideDir)) {
      if (f.endsWith(".md")) {
        files.push(`docs/guide/${f}`);
      }
    }
  }

  return files;
}

function verifyTargetUrl(sourceAbsPath, rawUrl, anchorCache, errors) {
  const trimmed = rawUrl.trim().split(/\s+/)[0] ?? "";
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("mailto:") ||
    trimmed.startsWith("data:")
  ) {
    return;
  }

  let targetAbsPath = null;
  let anchor = "";

  if (trimmed.startsWith("#")) {
    targetAbsPath = sourceAbsPath;
    anchor = decodeURIComponent(trimmed.slice(1));
  } else if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    let repoRel = null;
    if (trimmed.startsWith(RAW_GITHUB_PREFIX)) {
      repoRel = trimmed.slice(RAW_GITHUB_PREFIX.length);
    } else if (trimmed.startsWith(BLOB_GITHUB_PREFIX)) {
      repoRel = trimmed.slice(BLOB_GITHUB_PREFIX.length);
    } else if (trimmed.startsWith(TREE_GITHUB_PREFIX)) {
      repoRel = trimmed.slice(TREE_GITHUB_PREFIX.length);
    }
    if (repoRel === null) {
      return;
    }
    const [relPart, hashPart = ""] = repoRel.split("#");
    targetAbsPath = resolve(rootDir, decodeURIComponent(relPart));
    anchor = hashPart.length > 0 ? decodeURIComponent(hashPart) : "";
  } else {
    const [pathPart, hashPart = ""] = trimmed.split("#");
    const cleanPath = pathPart.split("?")[0] ?? "";
    targetAbsPath =
      cleanPath.length === 0
        ? sourceAbsPath
        : resolve(dirname(sourceAbsPath), decodeURIComponent(cleanPath));
    anchor = hashPart.length > 0 ? decodeURIComponent(hashPart) : "";
  }

  const relSource = relative(rootDir, sourceAbsPath);
  if (!existsSync(targetAbsPath)) {
    errors.push(`${relSource}: broken link target "${trimmed}" -> missing ${relative(rootDir, targetAbsPath)}`);
    return;
  }

  if (anchor.length > 0) {
    let anchorDocPath = targetAbsPath;
    if (statSync(targetAbsPath).isDirectory()) {
      anchorDocPath = resolve(targetAbsPath, "README.md");
    }
    if (existsSync(anchorDocPath) && extname(anchorDocPath) === ".md") {
      const validAnchors = collectAnchorsForFile(anchorDocPath, anchorCache);
      if (!validAnchors.has(anchor.toLowerCase()) && !validAnchors.has(anchor)) {
        errors.push(
          `${relSource}: broken heading anchor "${trimmed}" (#${anchor} not found in ${relative(rootDir, anchorDocPath)})`
        );
      }
    }
  }
}

const errors = [];

// 1. Verify llms-full.txt is 100% synchronized with README.md, docs/guide/*.md, and packages/*/README.md
const llmsFullPath = resolve(rootDir, "llms-full.txt");
const currentLlmsFull = existsSync(llmsFullPath) ? readFileSync(llmsFullPath, "utf8") : "";
const expectedLlmsFull = buildLlmsFullText();
if (currentLlmsFull !== expectedLlmsFull) {
  errors.push(
    'llms-full.txt is out of date with source docs. Run "pnpm run docs:llms" to regenerate.'
  );
}

// 2. Verify all local Markdown links, HTML image/picture sources, GitHub repo asset links, and heading anchors
const anchorCache = new Map();
for (const relDoc of listMarkdownTargets()) {
  const absDoc = resolve(rootDir, relDoc);
  const stripped = stripAllCodeForLinkScan(readFileSync(absDoc, "utf8"));

  for (const mdMatch of stripped.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    verifyTargetUrl(absDoc, mdMatch[1], anchorCache, errors);
  }
  for (const htmlAttr of stripped.matchAll(/\b(?:src|srcset|href)=["']([^"']+)["']/g)) {
    verifyTargetUrl(absDoc, htmlAttr[1], anchorCache, errors);
  }
}

if (errors.length > 0) {
  process.stderr.write(`Documentation verification failed (${String(errors.length)} issue(s)):\n`);
  for (const err of errors) {
    process.stderr.write(`  - ${err}\n`);
  }
  process.exit(1);
}
