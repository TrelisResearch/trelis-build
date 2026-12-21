/**
 * Git repository discovery (1-2 levels deep, skipping hidden and OS junk directories).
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
  "Movies",
  "venv",
  ".venv",
  "__pycache__",
  "dist",
  "build",
  "target",
  "tmp",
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
