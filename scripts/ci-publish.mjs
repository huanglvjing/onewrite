import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REGISTRY_URL = "https://registry.npmjs.org";

// Topological publish order: base zero-dep packages first, dependent adapters/bindings after
const PUBLISH_ORDER = ["core", "reconciler", "sqlite", "react", "testing"];

function sanitizeNpmrcForOidc() {
  if (process.env.NPM_TOKEN && process.env.NPM_TOKEN.trim().length > 0) {
    return;
  }
  const candidatePaths = [
    join(homedir(), ".npmrc"),
    process.env.NPM_CONFIG_USERCONFIG,
  ].filter((p) => typeof p === "string" && p.length > 0);

  for (const npmrcPath of candidatePaths) {
    if (!existsSync(npmrcPath)) {
      continue;
    }
    const lines = readFileSync(npmrcPath, "utf8").split(/\r?\n/);
    // Remove empty or literal "undefined" _authToken lines injected by changesets/action when NPM_TOKEN is unset
    const cleaned = lines.filter((line) => {
      const match = line.match(/:_authToken=(.*)$/);
      if (!match) {
        return true;
      }
      const tokenVal = (match[1] ?? "").trim();
      return tokenVal.length > 0 && tokenVal !== "undefined" && tokenVal !== "${NPM_TOKEN}";
    });
    if (cleaned.length !== lines.length) {
      writeFileSync(npmrcPath, `${cleaned.join("\n")}\n`, "utf8");
      process.stdout.write(`Cleaned empty/undefined _authToken from ${npmrcPath} for OIDC Trusted Publishing.\n`);
    }
  }
}

async function isVersionPublished(pkgName, version) {
  const url = `${REGISTRY_URL}/${encodeURIComponent(pkgName)}/${encodeURIComponent(version)}`;
  const res = await fetch(url, {
    headers: { accept: "application/json" },
  });
  return res.status === 200;
}

function extractChangelogNotes(pkgDir, version) {
  const changelogPath = join(pkgDir, "CHANGELOG.md");
  if (!existsSync(changelogPath)) {
    return "";
  }
  const content = readFileSync(changelogPath, "utf8");
  const escapedVer = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headingRegex = new RegExp(`^##\\s+${escapedVer}\\b.*$`, "m");
  const match = headingRegex.exec(content);
  if (!match || match.index === undefined) {
    return "";
  }
  const afterHeading = content.slice(match.index + match[0].length);
  const nextHeadingIdx = afterHeading.search(/^##\s+/m);
  const body = nextHeadingIdx === -1 ? afterHeading : afterHeading.slice(0, nextHeadingIdx);
  return body.trim();
}

function buildCleanEnv() {
  const env = { ...process.env };
  if (!env.NPM_TOKEN || env.NPM_TOKEN === "undefined") {
    delete env.NPM_TOKEN;
  }
  if (!env.NODE_AUTH_TOKEN || env.NODE_AUTH_TOKEN === "undefined") {
    delete env.NODE_AUTH_TOKEN;
  }
  return env;
}

async function main() {
  sanitizeNpmrcForOidc();
  const cleanEnv = buildCleanEnv();
  const isGitHubActions = process.env.GITHUB_ACTIONS === "true";
  const newlyPublished = [];

  for (const dirName of PUBLISH_ORDER) {
    const pkgDir = join(rootDir, "packages", dirName);
    const pkgJson = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    if (pkgJson.private) {
      continue;
    }

    const pkgName = pkgJson.name;
    const version = pkgJson.version;
    const tag = `${pkgName}@${version}`;

    if (await isVersionPublished(pkgName, version)) {
      process.stdout.write(`Skipping already published ${tag}\n`);
      continue;
    }

    const packTmpDir = mkdtempSync(join(tmpdir(), `onewrite-pack-${dirName}-`));
    try {
      // Pack with pnpm so workspace:* dependencies are rewritten to exact semver versions
      execFileSync("pnpm", ["--filter", pkgName, "pack", "--pack-destination", packTmpDir], {
        cwd: rootDir,
        env: cleanEnv,
        stdio: "inherit",
      });

      const tarballs = readdirSync(packTmpDir).filter((f) => f.endsWith(".tgz"));
      if (tarballs.length !== 1) {
        throw new Error(`Expected 1 packed tarball for ${pkgName}, found ${String(tarballs.length)}`);
      }
      const tarballPath = join(packTmpDir, tarballs[0]);

      // Publish with official npm CLI (>=11.5.1) for native OIDC Trusted Publishing & SLSA Provenance
      const publishArgs = [
        "publish",
        tarballPath,
        "--access",
        "public",
        "--registry",
        `${REGISTRY_URL}/`,
      ];
      if (isGitHubActions) {
        publishArgs.push("--provenance");
      }

      process.stdout.write(`Publishing ${tag} via npm CLI...\n`);
      execFileSync("npm", publishArgs, {
        cwd: pkgDir,
        env: cleanEnv,
        stdio: "inherit",
      });

      newlyPublished.push({ pkgDir, pkgName, version, tag });
      process.stdout.write(`New tag: ${tag}\n`);
    } finally {
      rmSync(packTmpDir, { recursive: true, force: true });
    }
  }

  if (newlyPublished.length === 0) {
    process.stdout.write("All workspace packages are already up to date on npm.\n");
    return;
  }

  // Create and push Git tags for newly published versions
  for (const item of newlyPublished) {
    const existingTag = execFileSync("git", ["tag", "-l", item.tag], {
      cwd: rootDir,
      encoding: "utf8",
    }).trim();
    if (existingTag.length === 0) {
      execFileSync("git", ["tag", item.tag], { cwd: rootDir, stdio: "inherit" });
    }
  }

  if (isGitHubActions) {
    execFileSync("git", ["push", "origin", "--tags"], {
      cwd: rootDir,
      env: cleanEnv,
      stdio: "inherit",
    });

    if (process.env.GITHUB_TOKEN) {
      for (const item of newlyPublished) {
        const notes = extractChangelogNotes(item.pkgDir, item.version) || `Release ${item.tag}`;
        try {
          execFileSync("gh", ["release", "view", item.tag], {
            cwd: rootDir,
            env: cleanEnv,
            stdio: "ignore",
          });
        } catch {
          execFileSync(
            "gh",
            ["release", "create", item.tag, "--title", item.tag, "--notes", notes],
            {
              cwd: rootDir,
              env: cleanEnv,
              stdio: "inherit",
            }
          );
        }
      }
    }
  }
}

await main();
