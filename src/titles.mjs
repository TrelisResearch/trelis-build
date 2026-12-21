/**
 * Native chat title resolvers for Claude Code, OpenAI Codex, and Google Antigravity.
 *
 * Zero native npm dependencies: uses JSONL directly, plus Node 22+ `node:sqlite`
 * or system `sqlite3 -readonly -json` when querying Antigravity / Codex SQLite stores.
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
 * Load Codex session titles and subagent IDs from `~/.codex/session_index.jsonl` and `state_5.sqlite`.
 * Returns `{ titles: Map<sessionId, title>, subagentIds: Set<sessionId> }`.
 */
export function loadCodexMeta({ homeDir = os.homedir() } = {}) {
  const titles = new Map();
  const subagentIds = new Set();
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
      "SELECT id, source, NULLIF(TRIM(name), '') AS n FROM threads WHERE COALESCE(archived, 0) = 0 ORDER BY updated_at DESC LIMIT 300;",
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
      const name = typeof row.n === "string" ? row.n.trim() : "";
      if (name && !titles.has(id)) titles.set(id, name);
    }
  }
  return { titles, subagentIds };
}

export function loadCodexTitles(opts = {}) {
  return loadCodexMeta(opts).titles;
}

/**
 * Load Antigravity conversation summaries from `~/.gemini/antigravity/conversation_summaries.db`.
 * Returns Map<conversationId, { title, repo, workdir, isSubagent }>.
 */
export function loadAntigravityMeta({ homeDir = os.homedir() } = {}) {
  const meta = new Map();
  const dbPath = path.join(homeDir, ".gemini", "antigravity", "conversation_summaries.db");
  if (!fs.existsSync(dbPath)) return meta;
  const rows = querySqliteJsonSync(
    dbPath,
    "SELECT conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT 200;",
  );
  for (const row of rows) {
    const id = typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
    if (!id) continue;
    const title = typeof row.title === "string" ? row.title.trim() : "";
    const isSubagent = Boolean(
      (typeof row.parent_conversation_id === "string" && row.parent_conversation_id.trim()) ||
        Number(row.nesting_depth || 0) > 0,
    );
    let workdir = "";
    let repo = "";
    if (typeof row.workspace_uris === "string" && row.workspace_uris.trim().startsWith("[")) {
      try {
        const uris = JSON.parse(row.workspace_uris);
        if (Array.isArray(uris) && typeof uris[0] === "string") {
          workdir = uris[0].replace(/^file:\/\//, "");
          repo = workdir ? path.basename(workdir) : "";
        }
      } catch {
        // ignore
      }
    }
    meta.set(id, { title, repo, workdir, isSubagent });
  }
  return meta;
}

export { tryNodeSqlite };
