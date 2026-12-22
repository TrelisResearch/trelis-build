/**
 * Native chat title, project, and annotation resolvers for Claude Code, OpenAI Codex, and Google Antigravity.
 *
 * Zero native npm dependencies: uses JSONL/JSON directly, plus Node 22+ `node:sqlite`
 * or system `sqlite3 -readonly -json` / `python3` sqlite3 when querying SQLite stores.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let nodeSqlitePromise = null;
async function tryNodeSqlite() {
  if (!nodeSqlitePromise) {
    nodeSqlitePromise = import("node:sqlite").catch(() => null);
  }
  return nodeSqlitePromise;
}

function querySqliteJsonSync(dbPath, sql) {
  if (!fs.existsSync(dbPath)) return [];
  // Prefer system `sqlite3 -readonly -json` (ships built-in on macOS and common Linux boxes).
  try {
    const res = spawnSync("sqlite3", ["-readonly", "-json", dbPath, sql], {
      encoding: "utf8",
      timeout: 3000,
    });
    if (res.status === 0 && res.stdout && res.stdout.trim().startsWith("[")) {
      const parsed = JSON.parse(res.stdout);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {
    // fall through
  }
  // Fallback to python3 stdlib sqlite3 if available.
  try {
    const py = [
      "import json, sqlite3, sys",
      "con = sqlite3.connect(f'file:{sys.argv[1]}?mode=ro', uri=True)",
      "con.row_factory = sqlite3.Row",
      "rows = [dict(r) for r in con.execute(sys.argv[2]).fetchall()]",
      "print(json.dumps(rows))",
    ].join("; ");
    const res = spawnSync("python3", ["-c", py, dbPath, sql], {
      encoding: "utf8",
      timeout: 3000,
    });
    if (res.status === 0 && res.stdout && res.stdout.trim().startsWith("[")) {
      const parsed = JSON.parse(res.stdout);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {
    // ignore
  }
  return [];
}

/**
 * Load Antigravity Projects (sidebar folders) from `~/.gemini/config/projects/*.json`.
 * Returns `{ list: Array<{ id, name, repos, isSidecar }>, byId: Map<id, project> }`.
 */
export function loadAntigravityProjects({ homeDir = os.homedir() } = {}) {
  const list = [];
  const byId = new Map();
  const projectsDir = path.join(homeDir, ".gemini", "config", "projects");
  let entries = [];
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return { list, byId };
  }

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const fp = path.join(projectsDir, entry.name);
    let obj;
    try {
      obj = JSON.parse(fs.readFileSync(fp, "utf8"));
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : entry.name.slice(0, -5);
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    if (!id || !name) continue;
    const isSidecar = Boolean(obj.sidecar && obj.sidecar.sidecarId && !(obj.projectResources?.resources?.length));
    const rawResources = Array.isArray(obj.projectResources?.resources) ? obj.projectResources.resources : [];
    const repos = [];
    const seenPaths = new Set();
    for (const res of rawResources) {
      const uri = res?.gitFolder?.folderUri || res?.folderUri || "";
      if (typeof uri !== "string" || !uri.trim()) continue;
      const p = uri.replace(/^file:\/\//, "");
      if (!p || seenPaths.has(p)) continue;
      seenPaths.add(p);
      repos.push({ name: path.basename(p), path: p });
    }
    const proj = { id, name, repos, isSidecar };
    byId.set(id, proj);
    if (!isSidecar && repos.length > 0) list.push(proj);
  }

  list.sort((a, b) => a.name.localeCompare(b.name));
  return { list, byId };
}

/**
 * Check if an Antigravity conversation has `archived: true` in its annotation pbtxt.
 */
export function isAntigravityArchived(sessionId, { homeDir = os.homedir(), store = "antigravity" } = {}) {
  if (!sessionId) return false;
  const annPath = path.join(homeDir, ".gemini", store, "annotations", `${sessionId}.pbtxt`);
  try {
    const raw = fs.readFileSync(annPath, "utf8");
    return /\barchived\s*:\s*true\b/i.test(raw);
  } catch {
    return false;
  }
}

/**
 * Load Codex session titles and subagent IDs from `~/.codex/session_index.jsonl` and `state_5.sqlite`.
 * Returns `{ titles: Map<sessionId, title>, subagentIds: Set<sessionId> }`.
 */
export function loadCodexMeta({ homeDir = os.homedir() } = {}) {
  const titles = new Map();
  const subagentIds = new Set();
  const archivedIds = new Set();
  const idxPath = path.join(homeDir, ".codex", "session_index.jsonl");
  try {
    const raw = fs.readFileSync(idxPath, "utf8");
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("{")) continue;
      try {
        const obj = JSON.parse(line);
        const id = typeof obj.id === "string" ? obj.id.trim() : "";
        const name = typeof obj.thread_name === "string" ? obj.thread_name.trim() : "";
        if (!id || !name) continue;
        if (name.toLowerCase() === "guardian review") {
          subagentIds.add(id);
          continue;
        }
        titles.set(id, name);
      } catch {
        // ignore malformed line
      }
    }
  } catch {
    // ignore missing file
  }

  const dbPath = path.join(homeDir, ".codex", "state_5.sqlite");
  if (fs.existsSync(dbPath)) {
    const rows = querySqliteJsonSync(
      dbPath,
      "SELECT id, source, COALESCE(archived, 0) AS archived, NULLIF(TRIM(name), '') AS n FROM threads ORDER BY updated_at DESC LIMIT 800;",
    );
    for (const row of rows) {
      const id = typeof row.id === "string" ? row.id.trim() : "";
      if (!id) continue;
      const src = typeof row.source === "string" ? row.source.toLowerCase() : "";
      if (src.includes("subagent") || src.includes("guardian")) {
        subagentIds.add(id);
        titles.delete(id);
        continue;
      }
      if (Number(row.archived) !== 0) {
        archivedIds.add(id);
      }
      const name = typeof row.n === "string" ? row.n.trim() : "";
      if (name && !titles.has(id)) titles.set(id, name);
    }
  }
  return { titles, subagentIds, archivedIds };
}

export function loadCodexTitles(opts = {}) {
  return loadCodexMeta(opts).titles;
}

/**
 * Load Antigravity conversation summaries from `~/.gemini/<store>/conversation_summaries.db`.
 * Supports both `store="antigravity"` (App) and `store="antigravity-cli"` (CLI).
 * Returns Map<conversationId, { title, preview, project, projectId, repo, workdir, workspaces, isSubagent, lastModifiedMs, source }>.
 */
export function loadAntigravityMeta({ homeDir = os.homedir(), store = "antigravity", limit = 500 } = {}) {
  const meta = new Map();
  const dbPath = path.join(homeDir, ".gemini", store, "conversation_summaries.db");
  if (!fs.existsSync(dbPath)) return meta;
  const { byId: projectsById } = loadAntigravityProjects({ homeDir });
  const rows = querySqliteJsonSync(
    dbPath,
    `SELECT conversation_id, title, preview, workspace_uris, project_id, parent_conversation_id, nesting_depth, last_modified_time FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT ${Number(limit) || 500};`,
  );
  const source = store === "antigravity-cli" ? "cli" : "app";
  for (const row of rows) {
    const id = typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
    if (!id) continue;
    const title = typeof row.title === "string" ? row.title.trim() : "";
    const preview = typeof row.preview === "string" ? row.preview.trim() : "";
    const projectId = typeof row.project_id === "string" ? row.project_id.trim() : "";
    const projObj = projectId ? projectsById.get(projectId) : null;
    const project = projObj ? projObj.name : "";
    const isSubagent = Boolean(
      (typeof row.parent_conversation_id === "string" && row.parent_conversation_id.trim()) ||
        Number(row.nesting_depth || 0) > 0,
    );
    const workspacePaths = [];
    if (typeof row.workspace_uris === "string" && row.workspace_uris.trim().startsWith("[")) {
      try {
        const uris = JSON.parse(row.workspace_uris);
        if (Array.isArray(uris)) {
          for (const u of uris) {
            if (typeof u === "string" && u.trim()) {
              workspacePaths.push(u.replace(/^file:\/\//, ""));
            }
          }
        }
      } catch {
        // ignore
      }
    }
    const workspaces = workspacePaths.map((p) => path.basename(p)).filter(Boolean);
    const workdir = workspacePaths[0] || (projObj?.repos?.[0]?.path || "");
    const repo = project || workspaces[0] || "";
    let lastModifiedMs = 0;
    if (typeof row.last_modified_time === "string" && row.last_modified_time.trim()) {
      const parsed = Date.parse(row.last_modified_time);
      if (Number.isFinite(parsed)) lastModifiedMs = parsed;
    }
    meta.set(id, {
      title,
      preview,
      project,
      projectId,
      repo,
      workdir,
      workspaces,
      isSubagent,
      lastModifiedMs,
      source,
    });
  }
  return meta;
}

export { tryNodeSqlite };
