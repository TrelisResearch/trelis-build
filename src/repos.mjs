/**
 * Git repository discovery (1-2 levels deep, skipping hidden and OS junk directories)
 * and bounded on-demand folder structure inspection.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SKIP_DIRS = new Set([
  "node_modules",
  "Library",
  "Applications",
  "Desktop",
  "Downloads",
  "Documents",
  "Pictures",
  "Movies",
  "Music",
  "Public",
  "venv",
  ".venv",
  "__pycache__",
  "dist",
  "build",
  "target",
  "tmp",
  ".git",
  ".next",
  ".astro",
  ".pytest_cache",
  ".ruff_cache",
]);

function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function hasGit(p) {
  try {
    fs.statSync(path.join(p, ".git"));
    return true;
  } catch {
    return false;
  }
}

function safeChildDirs(dirPath) {
  try {
    return fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function scanRepos(root, add, { maxDepth = 2, maxRepos = 80, depth = 1 } = {}) {
  if (depth > maxDepth) return;
  for (const entry of safeChildDirs(root)) {
    const child = path.join(root, entry.name);
    if (hasGit(child)) {
      if (!add(child, maxRepos)) return;
    } else if (depth < maxDepth) {
      scanRepos(child, add, { maxDepth, maxRepos, depth: depth + 1 });
    }
  }
}

export function discoverRepos(explicitRepos = [], workspaces = [], { cwd = process.cwd(), maxRepos = 80 } = {}) {
  const out = [];
  const seen = new Set();
  const add = (dirPath, limit = maxRepos) => {
    if (out.length >= limit) return false;
    const resolved = path.resolve(expandHome(dirPath));
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
    return out.length < limit;
  };

  for (const r of explicitRepos) add(r, Number.MAX_SAFE_INTEGER);
  for (const ws of workspaces) {
    const root = path.resolve(expandHome(ws));
    if (!isDir(root)) continue;
    if (hasGit(root)) add(root);
    else scanRepos(root, add, { maxDepth: 2, maxRepos });
  }
  if (!out.length) {
    if (hasGit(cwd)) {
      add(cwd);
    } else {
      scanRepos(cwd, add, { maxDepth: 2, maxRepos });
      if (!out.length) add(cwd);
    }
  }
  return out;
}

/**
 * Inspect bounded folder structure inside a repository (prevents path traversal outside `repoRoot`).
 */
export function listRepoFolders(repoRoot, { subpath = "", maxDepth = 2, maxEntries = 60 } = {}) {
  const root = path.resolve(expandHome(repoRoot));
  const cleanSub = String(subpath || "").trim().replace(/^\/+/, "");
  const target = cleanSub ? path.resolve(root, cleanSub) : root;
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Path "${subpath}" escapes repository root.`);
  }
  if (!isDir(target)) {
    throw new Error(`Directory not found: "${cleanSub || "."}"`);
  }

  const boundedDepth = Math.max(1, Math.min(3, Number(maxDepth) || 2));
  let count = 0;

  const walk = (dir, depth) => {
    let raw = [];
    try {
      raw = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const dirs = [];
    const files = [];
    for (const e of raw) {
      if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
      if (e.isDirectory()) dirs.push(e);
      else if (e.isFile()) files.push(e);
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.name.localeCompare(b.name));

    const items = [];
    for (const d of dirs) {
      if (count >= maxEntries) break;
      count += 1;
      const node = { name: d.name, type: "dir" };
      if (depth < boundedDepth && count < maxEntries) {
        const sub = walk(path.join(dir, d.name), depth + 1);
        if (sub.length) node.children = sub;
      }
      items.push(node);
    }
    if (depth === 1) {
      for (const f of files.slice(0, 15)) {
        if (count >= maxEntries) break;
        count += 1;
        items.push({ name: f.name, type: "file" });
      }
    }
    return items;
  };

  return {
    root,
    subpath: cleanSub,
    entries: walk(target, 1),
    truncated: count >= maxEntries,
  };
}
