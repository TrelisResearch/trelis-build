/**
 * Local transcript resolution, auto-discovery of recent sessions, disk search, and bounded JSONL reading.
 *
 * Reads native transcript stores directly on disk without uploading raw files to any database:
 * - Antigravity App: ~/.gemini/antigravity/brain/<session>/.system_generated/logs/transcript.jsonl
 * - Antigravity CLI: ~/.gemini/antigravity-cli/brain/<session>/.system_generated/logs/transcript.jsonl
 * - Codex:           ~/.codex/sessions/<...>/rollout-*-<session>.jsonl
 * - Claude Code:     ~/.claude/projects/<project>/<session>.jsonl
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isAntigravityArchived, loadAntigravityMeta, loadCodexMeta } from "./titles.mjs";

export const ACTIVE_WINDOW_SECONDS = 600;
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const ROLLOUT_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const NOISE_TAG_RE =
  /<(?:system-reminder|local-command-caveat|command-name|command-message|command-args)>[\s\S]*?<\/(?:system-reminder|local-command-caveat|command-name|command-message|command-args)>/gi;
const LOCAL_STDOUT_RE = /<\/?(?:local-command-stdout|USER_REQUEST)>/gi;
const RATE_LIMIT_LINE_RE = /((?:you've )?hit your (?:weekly|fable|usage) limit[^\n]{0,80})/i;
const SKIP_BLOCK_TYPES = new Set(["tool_result", "tool_use", "thinking", "redacted_thinking", "server_tool_use"]);

function safeStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function safeReaddir(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function walkFiles(rootDir, predicate, maxDepth = 5, depth = 0, out = []) {
  if (depth > maxDepth) return out;
  for (const entry of safeReaddir(rootDir)) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, maxDepth, depth + 1, out);
    } else if (entry.isFile() && predicate(entry.name, full)) {
      out.push(full);
    }
  }
  return out;
}

export function locateTranscript(provider, sessionId, { homeDir = os.homedir() } = {}) {
  if (!sessionId || !SESSION_ID_RE.test(sessionId)) return null;
  if (provider === "antigravity") {
    for (const store of ["antigravity", "antigravity-cli"]) {
      const candidate = path.join(
        homeDir,
        ".gemini",
        store,
        "brain",
        sessionId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      const st = safeStat(candidate);
      if (st && st.isFile()) return candidate;
    }
    return null;
  }
  if (provider === "claude") {
    const projectsRoot = path.join(homeDir, ".claude", "projects");
    for (const entry of safeReaddir(projectsRoot)) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(projectsRoot, entry.name, `${sessionId}.jsonl`);
      const st = safeStat(candidate);
      if (st && st.isFile()) return candidate;
    }
    return null;
  }
  if (provider === "codex") {
    const suffix = `-${sessionId}.jsonl`;
    for (const store of [
      path.join(homeDir, ".codex", "sessions"),
      path.join(homeDir, ".codex", "archived_sessions"),
    ]) {
      const hits = walkFiles(store, (name) => name.startsWith("rollout-") && name.endsWith(suffix), 5);
      if (hits.length > 0) return hits[0];
    }
    return null;
  }
  return null;
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === "string" && block.trim()) {
        parts.push(block.trim());
      } else if (block && typeof block === "object") {
        const btype = String(block.type || "").toLowerCase();
        if (btype && SKIP_BLOCK_TYPES.has(btype)) continue;
        const txt = block.text || block.content || block.output;
        if (typeof txt === "string" && txt.trim()) parts.push(txt.trim());
      }
    }
    return parts.join("\n").trim();
  }
  return "";
}

export function cleanTurnText(text) {
  const cleaned = String(text || "")
    .replace(NOISE_TAG_RE, "")
    .replace(LOCAL_STDOUT_RE, "")
    .trim();
  if (cleaned.startsWith("This session is being continued from a previous conversation")) {
    return "";
  }
  return cleaned;
}

export function parseJsonlWithMeta(filePath, { maxTurns = 24, maxCharsPerTurn = 1200 } = {}) {
  const st = safeStat(filePath);
  if (!st || !st.isFile()) return { turns: [], cwd: "", firstUser: "", explicitTitle: "" };
  let rawText = "";
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch {
    return { turns: [], cwd: "", firstUser: "", explicitTitle: "" };
  }

  const turns = [];
  let cwd = "";
  let firstUser = "";
  let explicitTitle = "";

  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;

    // Native Claude Code title events (`custom-title`, `ai-title`, `summary`, `agent-name`).
    const evType = String(obj.type || "").toLowerCase();
    if (evType === "custom-title" && typeof obj.customTitle === "string" && obj.customTitle.trim()) {
      explicitTitle = obj.customTitle.trim();
    } else if (evType === "ai-title" && typeof obj.aiTitle === "string" && obj.aiTitle.trim()) {
      explicitTitle = obj.aiTitle.trim();
    } else if (evType === "summary" && typeof obj.summary === "string" && obj.summary.trim() && !explicitTitle) {
      explicitTitle = obj.summary.trim();
    } else if (evType === "agent-name" && typeof obj.agentName === "string" && obj.agentName.trim() && !explicitTitle) {
      explicitTitle = obj.agentName.trim();
    }

    if (!cwd) {
      const payload = obj.payload && typeof obj.payload === "object" ? obj.payload : {};
      const cand = obj.cwd || payload.cwd || obj.workdir;
      if (typeof cand === "string" && cand.trim()) cwd = cand.trim();
    }

    let role = "";
    let text = "";
    const msg = obj.message && typeof obj.message === "object" ? obj.message : obj;
    const rawRole = String(msg.role || obj.role || obj.type || "").toLowerCase();
    const rawSource = String(obj.source || "").toLowerCase();

    if (rawRole === "user" || rawRole === "human" || rawRole === "user_input") {
      role = "user";
      text = extractTextFromContent(msg.content || obj.content || obj.text || obj.prompt);
    } else if (
      rawRole === "assistant" ||
      rawRole === "model" ||
      rawRole === "agent" ||
      rawRole === "planner_response"
    ) {
      role = "assistant";
      text = extractTextFromContent(msg.content || obj.content || obj.text || obj.result || obj.response);
    } else if (rawSource === "user_explicit" && obj.content) {
      role = "user";
      text = extractTextFromContent(obj.content);
    } else if (obj.type === "item.completed" && obj.item && typeof obj.item === "object") {
      const itype = String(obj.item.type || "").toLowerCase();
      if (itype === "agent_message" || itype === "assistant_message" || itype === "message") {
        role = "assistant";
        text = String(obj.item.text || "").trim();
      } else if (itype === "user_message") {
        role = "user";
        text = String(obj.item.text || "").trim();
      }
    }

    if (role && text) {
      text = cleanTurnText(text);
      if (!text) continue;
      if (role === "user" && !firstUser) firstUser = text;
      if (text.length > maxCharsPerTurn) {
        text = `${text.slice(0, maxCharsPerTurn - 3).trimEnd()}...`;
      }
      turns.push({ role, text });
    }
  }

  return {
    turns: maxTurns > 0 ? turns.slice(-maxTurns) : turns,
    cwd,
    firstUser,
    explicitTitle,
  };
}

export function parseJsonlTurns(filePath, opts = {}) {
  return parseJsonlWithMeta(filePath, opts).turns;
}

export function detectRecentClaudeRateLimit({ homeDir = os.homedir(), maxAgeHours = 24, nowMs = Date.now() } = {}) {
  const root = path.join(homeDir, ".claude", "projects");
  const cutoffMs = nowMs - maxAgeHours * 3600 * 1000;
  const newest = [];

  for (const dirEntry of safeReaddir(root)) {
    if (!dirEntry.isDirectory()) continue;
    const dirPath = path.join(root, dirEntry.name);
    for (const f of safeReaddir(dirPath)) {
      if (!f.isFile() || !f.name.endsWith(".jsonl") || f.name.startsWith("agent-")) continue;
      const full = path.join(dirPath, f.name);
      const st = safeStat(full);
      if (st && st.mtimeMs >= cutoffMs) newest.push({ mtimeMs: st.mtimeMs, full });
    }
  }

  newest.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const item of newest.slice(0, 3)) {
    const { turns } = parseJsonlWithMeta(item.full, { maxTurns: 6, maxCharsPerTurn: 400 });
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i].role !== "assistant") continue;
      const match = RATE_LIMIT_LINE_RE.exec(turns[i].text);
      return match ? match[1].trim() : "";
    }
  }
  return "";
}

function compactTitle(firstUser, fallback) {
  const clean = String(firstUser || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return fallback;
  return clean.length > 64 ? `${clean.slice(0, 64).trimEnd()}...` : clean;
}

function normalizeMatchTokens(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function matchesProjectFilter(item, projectFilter) {
  if (!projectFilter) return true;
  const needle = projectFilter.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (!needle) return true;
  const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const projNorm = norm(item.project);
  if (projNorm) {
    if (projNorm === needle || projNorm.includes(needle)) return true;
    // Also allow matching one of the project's attached workspaces if user asked by repo name (e.g. `trelis-api`).
    return (item.workspaces || []).some((w) => {
      const wn = norm(w);
      return wn && (wn === needle || wn.includes(needle));
    });
  }
  const hay = [item.repo || "", ...(item.workspaces || []), item.workdir || ""].map(norm);
  return hay.some((h) => h && (h === needle || h.includes(needle)));
}

function scoreSearchMatch(item, queryTokens) {
  if (!queryTokens.length) return 1;
  const titleLow = String(item.title || "").toLowerCase();
  const projectLow = `${item.project || ""} ${item.repo || ""} ${(item.workspaces || []).join(" ")}`.toLowerCase();
  const bodyLow = `${item.preview || ""} ${item.snippet || ""}`.toLowerCase();
  let hits = 0;
  let score = 0;
  for (const tok of queryTokens) {
    if (titleLow.includes(tok)) {
      hits += 1;
      score += 10;
    } else if (projectLow.includes(tok)) {
      hits += 1;
      score += 6;
    } else if (bodyLow.includes(tok)) {
      hits += 1;
      score += 3;
    }
  }
  if (hits === 0) return 0;
  if (hits === queryTokens.length) score += 8;
  return score;
}

export function isEphemeralWorkdir(workdir) {
  const p = String(workdir || "").replace(/\\/g, "/");
  if (!p) return false;
  return (
    p.includes("/.cache/") ||
    p.endsWith("/.cache") ||
    p.startsWith("/tmp/") ||
    p.startsWith("/private/tmp/") ||
    p.startsWith("/var/folders/")
  );
}

function isEphemeralClaudeFolder(folderName) {
  const name = String(folderName || "");
  return (
    name.includes("--cache-") ||
    name.startsWith("-tmp-") ||
    name.startsWith("-private-tmp-") ||
    name.startsWith("-var-folders-")
  );
}

export function discoverRecentSessions({
  homeDir = os.homedir(),
  maxAgeHours = 72,
  limit = 40,
  excludeSessionKeys = null,
  includeArchived = false,
  nowMs = Date.now(),
} = {}) {
  const cutoffMs = nowMs - Math.max(60, maxAgeHours * 3600) * 1000;
  const candidates = [];

  // Claude Code
  const claudeRoot = path.join(homeDir, ".claude", "projects");
  for (const dirEntry of safeReaddir(claudeRoot)) {
    if (!dirEntry.isDirectory() || isEphemeralClaudeFolder(dirEntry.name)) continue;
    const dirPath = path.join(claudeRoot, dirEntry.name);
    for (const f of safeReaddir(dirPath)) {
      if (!f.isFile() || !f.name.endsWith(".jsonl") || f.name.startsWith("agent-")) continue;
      const sid = f.name.slice(0, -".jsonl".length);
      if (!SESSION_ID_RE.test(sid)) continue;
      const full = path.join(dirPath, f.name);
      const st = safeStat(full);
      if (st && st.mtimeMs >= cutoffMs) {
        candidates.push({ mtimeMs: st.mtimeMs, provider: "claude", source: "cli", sessionId: sid, full, archived: false });
      }
    }
  }

  // Codex (active sessions; plus archived_sessions when includeArchived is true)
  const codexDirs = [
    { dir: path.join(homeDir, ".codex", "sessions"), fromArchivedDir: false },
    ...(includeArchived ? [{ dir: path.join(homeDir, ".codex", "archived_sessions"), fromArchivedDir: true }] : []),
  ];
  for (const { dir, fromArchivedDir } of codexDirs) {
    const codexFiles = walkFiles(
      dir,
      (name) => name.startsWith("rollout-") && name.endsWith(".jsonl") && !name.startsWith("agent-"),
      5,
    );
    for (const full of codexFiles) {
      const st = safeStat(full);
      if (!st || st.mtimeMs < cutoffMs) continue;
      const stem = path.basename(full, ".jsonl");
      const m = ROLLOUT_UUID_RE.exec(stem);
      const sid = m ? m[1] : stem;
      if (SESSION_ID_RE.test(sid)) {
        candidates.push({
          mtimeMs: st.mtimeMs,
          provider: "codex",
          source: "cli",
          sessionId: sid,
          full,
          archived: fromArchivedDir,
        });
      }
    }
  }

  // Antigravity (both App `~/.gemini/antigravity` and CLI `~/.gemini/antigravity-cli`)
  for (const store of ["antigravity", "antigravity-cli"]) {
    const agBrain = path.join(homeDir, ".gemini", store, "brain");
    const source = store === "antigravity-cli" ? "cli" : "app";
    for (const dirEntry of safeReaddir(agBrain)) {
      if (!dirEntry.isDirectory() || !SESSION_ID_RE.test(dirEntry.name)) continue;
      const full = path.join(agBrain, dirEntry.name, ".system_generated", "logs", "transcript.jsonl");
      const st = safeStat(full);
      if (st && st.mtimeMs >= cutoffMs) {
        candidates.push({
          mtimeMs: st.mtimeMs,
          provider: "antigravity",
          source,
          store,
          sessionId: dirEntry.name,
          full,
          archived: false,
        });
      }
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const { titles: codexTitles, subagentIds: codexSubagentIds, archivedIds: codexArchivedIds } = loadCodexMeta({
    homeDir,
  });
  const agAppMeta = loadAntigravityMeta({ homeDir, store: "antigravity", limit: 500 });
  const agCliMeta = loadAntigravityMeta({ homeDir, store: "antigravity-cli", limit: 200 });
  const discovered = [];
  const seen = new Set();

  for (const cand of candidates) {
    const key = `${cand.provider}:${cand.sessionId}`;
    if (seen.has(key)) continue;
    const locallyArchived = Boolean(excludeSessionKeys && excludeSessionKeys.has(key));
    if (!includeArchived && locallyArchived) continue;
    if (cand.provider === "codex" && codexSubagentIds.has(cand.sessionId)) continue;

    let isArchived = Boolean(cand.archived) || locallyArchived;
    if (cand.provider === "codex" && codexArchivedIds.has(cand.sessionId)) {
      isArchived = true;
    }

    let agInfo = null;
    if (cand.provider === "antigravity") {
      agInfo = (cand.store === "antigravity-cli" ? agCliMeta : agAppMeta).get(cand.sessionId) || null;
      if (agInfo && agInfo.isSubagent) continue;
      if (isAntigravityArchived(cand.sessionId, { homeDir, store: cand.store })) {
        isArchived = true;
      }
    }

    if (!includeArchived && isArchived) continue;

    const { turns, cwd, firstUser, explicitTitle } = parseJsonlWithMeta(cand.full, {
      maxTurns: 8,
      maxCharsPerTurn: 600,
    });
    if (!turns.length) continue;
    const explicitWorkdir = cwd || (agInfo && agInfo.workdir) || "";
    if (isEphemeralWorkdir(explicitWorkdir)) continue;
    const workdir = explicitWorkdir || homeDir;
    seen.add(key);

    const project = (agInfo && agInfo.project) || "";
    const workspaces = (agInfo && agInfo.workspaces) || [];
    const repo =
      project ||
      (cwd
        ? path.basename(cwd)
        : (agInfo && agInfo.repo) || (cand.provider === "claude" ? path.basename(path.dirname(cand.full)) : ""));
    const providerLabel = cand.provider.charAt(0).toUpperCase() + cand.provider.slice(1);
    const nativeTitle =
      explicitTitle ||
      (cand.provider === "codex" ? codexTitles.get(cand.sessionId) : "") ||
      (agInfo && agInfo.title) ||
      "";
    const title = nativeTitle
      ? compactTitle(nativeTitle, `${providerLabel} session ${cand.sessionId.slice(0, 6)}`)
      : compactTitle(firstUser, `${providerLabel} session ${cand.sessionId.slice(0, 6)}`);
    discovered.push({
      provider: cand.provider,
      source: cand.source || "cli",
      sessionId: cand.sessionId,
      title,
      hasNativeTitle: Boolean(nativeTitle),
      project,
      workspaces,
      repo,
      workdir,
      lastUpdated: cand.mtimeMs / 1000,
      turns,
      archived: isArchived,
    });
    if (discovered.length >= limit) break;
  }

  return discovered;
}

/**
 * Search all sessions on disk (beyond the recent discovery window), across Antigravity App/CLI,
 * Claude Code, and Codex, with optional `query`, `project`, and `provider` filters.
 */
export function searchDiskSessions({
  homeDir = os.homedir(),
  query = "",
  project = "",
  provider = "",
  limit = 15,
  excludeSessionKeys = null,
  includeArchived = false,
} = {}) {
  const provFilter = String(provider || "").trim().toLowerCase();
  const projectFilter = String(project || "").trim();
  const queryTokens = normalizeMatchTokens(query);
  const matches = [];
  const seen = new Set();

  // 1. Antigravity App + CLI via conversation_summaries.db (fast SQLite scan across hundreds of chats).
  if (!provFilter || provFilter === "antigravity") {
    for (const store of ["antigravity", "antigravity-cli"]) {
      const meta = loadAntigravityMeta({ homeDir, store, limit: store === "antigravity" ? 500 : 200 });
      for (const [sid, info] of meta.entries()) {
        if (info.isSubagent) continue;
        const key = `antigravity:${sid}`;
        if (seen.has(key)) continue;
        const locallyArchived = Boolean(excludeSessionKeys && excludeSessionKeys.has(key));
        const isArchived = locallyArchived || isAntigravityArchived(sid, { homeDir, store });
        if (!includeArchived && isArchived) continue;
        if (!matchesProjectFilter(info, projectFilter)) continue;
        const score = scoreSearchMatch(info, queryTokens);
        if (score <= 0) continue;
        seen.add(key);

        const tpath = locateTranscript("antigravity", sid, { homeDir });
        let turns = [];
        let mtimeMs = info.lastModifiedMs || 0;
        if (tpath) {
          const st = safeStat(tpath);
          if (st && st.mtimeMs > mtimeMs) mtimeMs = st.mtimeMs;
          turns = parseJsonlWithMeta(tpath, { maxTurns: 4, maxCharsPerTurn: 400 }).turns;
        }
        matches.push({
          score,
          provider: "antigravity",
          source: info.source,
          sessionId: sid,
          title: compactTitle(info.title || info.preview, `Antigravity session ${sid.slice(0, 6)}`),
          hasNativeTitle: Boolean(info.title),
          project: info.project,
          workspaces: info.workspaces,
          repo: info.repo,
          workdir: info.workdir || homeDir,
          lastUpdated: mtimeMs / 1000,
          turns,
          snippet: turns.length ? turns[turns.length - 1].text.slice(0, 180) : info.preview.slice(0, 180),
          archived: isArchived,
        });
      }
    }
  }

  // 2. Claude Code (scan up to 150 newest jsonl files).
  if (!provFilter || provFilter === "claude") {
    const claudeRoot = path.join(homeDir, ".claude", "projects");
    const claudeFiles = [];
    for (const dirEntry of safeReaddir(claudeRoot)) {
      if (!dirEntry.isDirectory() || isEphemeralClaudeFolder(dirEntry.name)) continue;
      const dirPath = path.join(claudeRoot, dirEntry.name);
      for (const f of safeReaddir(dirPath)) {
        if (!f.isFile() || !f.name.endsWith(".jsonl") || f.name.startsWith("agent-")) continue;
        const sid = f.name.slice(0, -".jsonl".length);
        if (!SESSION_ID_RE.test(sid)) continue;
        const full = path.join(dirPath, f.name);
        const st = safeStat(full);
        if (st) claudeFiles.push({ mtimeMs: st.mtimeMs, sid, full, folder: dirEntry.name });
      }
    }
    claudeFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of claudeFiles.slice(0, 120)) {
      const key = `claude:${item.sid}`;
      if (seen.has(key)) continue;
      const locallyArchived = Boolean(excludeSessionKeys && excludeSessionKeys.has(key));
      if (!includeArchived && locallyArchived) continue;
      const { turns, cwd, firstUser, explicitTitle } = parseJsonlWithMeta(item.full, {
        maxTurns: 4,
        maxCharsPerTurn: 400,
      });
      if (!turns.length || isEphemeralWorkdir(cwd)) continue;
      const repo = cwd ? path.basename(cwd) : item.folder;
      const title = compactTitle(explicitTitle || firstUser, `Claude session ${item.sid.slice(0, 6)}`);
      const candObj = {
        title,
        project: "",
        repo,
        workspaces: repo ? [repo] : [],
        workdir: cwd || homeDir,
        snippet: turns[turns.length - 1].text.slice(0, 180),
      };
      if (!matchesProjectFilter(candObj, projectFilter)) continue;
      const score = scoreSearchMatch(candObj, queryTokens);
      if (score <= 0) continue;
      seen.add(key);
      matches.push({
        score,
        provider: "claude",
        source: "cli",
        sessionId: item.sid,
        title,
        hasNativeTitle: Boolean(explicitTitle),
        project: "",
        workspaces: candObj.workspaces,
        repo,
        workdir: cwd || homeDir,
        lastUpdated: item.mtimeMs / 1000,
        turns,
        snippet: candObj.snippet,
        archived: locallyArchived,
      });
    }
  }

  // 3. Codex (scan up to 120 newest rollouts; include archived_sessions when includeArchived is true).
  if (!provFilter || provFilter === "codex") {
    const { titles: codexTitles, subagentIds: codexSubagentIds, archivedIds: codexArchivedIds } = loadCodexMeta({
      homeDir,
    });
    const codexDirs = [
      { dir: path.join(homeDir, ".codex", "sessions"), fromArchivedDir: false },
      ...(includeArchived ? [{ dir: path.join(homeDir, ".codex", "archived_sessions"), fromArchivedDir: true }] : []),
    ];
    const codexFiles = [];
    for (const { dir, fromArchivedDir } of codexDirs) {
      for (const full of walkFiles(
        dir,
        (name) => name.startsWith("rollout-") && name.endsWith(".jsonl") && !name.startsWith("agent-"),
        5,
      )) {
        const st = safeStat(full);
        const stem = path.basename(full, ".jsonl");
        const m = ROLLOUT_UUID_RE.exec(stem);
        const sid = m ? m[1] : stem;
        if (st && SESSION_ID_RE.test(sid)) {
          codexFiles.push({ mtimeMs: st.mtimeMs, sid, full, fromArchivedDir });
        }
      }
    }
    codexFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const item of codexFiles.slice(0, 120)) {
      if (codexSubagentIds.has(item.sid)) continue;
      const key = `codex:${item.sid}`;
      if (seen.has(key)) continue;
      const locallyArchived = Boolean(excludeSessionKeys && excludeSessionKeys.has(key));
      const isArchived = item.fromArchivedDir || locallyArchived || codexArchivedIds.has(item.sid);
      if (!includeArchived && isArchived) continue;
      const nativeTitle = codexTitles.get(item.sid) || "";
      const { turns, cwd, firstUser } = parseJsonlWithMeta(item.full, { maxTurns: 4, maxCharsPerTurn: 400 });
      if ((!turns.length && !nativeTitle) || isEphemeralWorkdir(cwd)) continue;
      const repo = cwd ? path.basename(cwd) : "";
      const title = compactTitle(nativeTitle || firstUser, `Codex session ${item.sid.slice(0, 6)}`);
      const candObj = {
        title,
        project: "",
        repo,
        workspaces: repo ? [repo] : [],
        workdir: cwd || homeDir,
        snippet: turns.length ? turns[turns.length - 1].text.slice(0, 180) : "",
      };
      if (!matchesProjectFilter(candObj, projectFilter)) continue;
      const score = scoreSearchMatch(candObj, queryTokens);
      if (score <= 0) continue;
      seen.add(key);
      matches.push({
        score,
        provider: "codex",
        source: "cli",
        sessionId: item.sid,
        title,
        hasNativeTitle: Boolean(nativeTitle),
        project: "",
        workspaces: candObj.workspaces,
        repo,
        workdir: cwd || homeDir,
        lastUpdated: item.mtimeMs / 1000,
        turns,
        snippet: candObj.snippet,
        archived: isArchived,
      });
    }
  }

  matches.sort((a, b) => b.score - a.score || b.lastUpdated - a.lastUpdated);
  return matches.slice(0, limit);
}

export function isRecentlyActive(filePath, { nowMs = Date.now() } = {}) {
  if (!filePath) return false;
  const st = safeStat(filePath);
  if (!st) return false;
  return (nowMs - st.mtimeMs) / 1000 < ACTIVE_WINDOW_SECONDS;
}

export function buildHandoffPrefix(originProvider, sessionId, workdir, { homeDir = os.homedir() } = {}) {
  const tpath = locateTranscript(originProvider, sessionId, { homeDir });
  const lines = [`[Cross-provider handoff from ${originProvider} session ${sessionId} in ${workdir}.`];
  if (tpath) {
    lines.push(`Previous transcript on disk: ${tpath}`);
    const recent = parseJsonlTurns(tpath, { maxTurns: 4, maxCharsPerTurn: 300 });
    if (recent.length) {
      lines.push("Recent turns:");
      for (const turn of recent) {
        lines.push(`- ${turn.role}: ${turn.text}`);
      }
    }
  }
  lines.push("Continue seamlessly from this context.]\n\n");
  return lines.join("\n");
}
