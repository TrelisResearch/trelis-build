/**
 * Local transcript resolution, auto-discovery of recent sessions, and bounded JSONL reading.
 *
 * Reads native transcript stores directly on disk without uploading raw files to any database:
 * - Antigravity: ~/.gemini/antigravity/brain/<session>/.system_generated/logs/transcript.jsonl
 * - Codex:       ~/.codex/sessions/<...>/rollout-*-<session>.jsonl
 * - Claude Code: ~/.claude/projects/<project>/<session>.jsonl
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadAntigravityMeta, loadCodexMeta } from "./titles.mjs";

export const ACTIVE_WINDOW_SECONDS = 600;
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const ROLLOUT_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const NOISE_TAG_RE =
  /<(?:system-reminder|local-command-caveat|command-name|command-message|command-args)>[\s\S]*?<\/(?:system-reminder|local-command-caveat|command-name|command-message|command-args)>/gi;
const LOCAL_STDOUT_RE = /<\/?(?:local-command-stdout|USER_REQUEST)>/gi;
const RATE_LIMIT_LINE_RE = /((?:you've )?hit your (?:weekly|fable|usage) limit[^\n]{0,80})/i;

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
    const candidate = path.join(
      homeDir,
      ".gemini",
      "antigravity",
      "brain",
      sessionId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const st = safeStat(candidate);
    return st && st.isFile() ? candidate : null;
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
  if (!st || !st.isFile()) return { turns: [], cwd: "", firstUser: "" };
  let rawText = "";
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch {
    return { turns: [], cwd: "", firstUser: "" };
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
  return clean.length > 52 ? `${clean.slice(0, 52).trimEnd()}...` : clean;
}

export function discoverRecentSessions({
  homeDir = os.homedir(),
  maxAgeHours = 24,
  limit = 12,
  nowMs = Date.now(),
} = {}) {
  const cutoffMs = nowMs - Math.max(60, maxAgeHours * 3600) * 1000;
  const candidates = [];

  // Claude Code
  const claudeRoot = path.join(homeDir, ".claude", "projects");
  for (const dirEntry of safeReaddir(claudeRoot)) {
    if (!dirEntry.isDirectory()) continue;
    const dirPath = path.join(claudeRoot, dirEntry.name);
    for (const f of safeReaddir(dirPath)) {
      if (!f.isFile() || !f.name.endsWith(".jsonl") || f.name.startsWith("agent-")) continue;
      const sid = f.name.slice(0, -".jsonl".length);
      if (!SESSION_ID_RE.test(sid)) continue;
      const full = path.join(dirPath, f.name);
      const st = safeStat(full);
      if (st && st.mtimeMs >= cutoffMs) {
        candidates.push({ mtimeMs: st.mtimeMs, provider: "claude", sessionId: sid, full });
      }
    }
  }

  // Codex
  const codexFiles = walkFiles(
    path.join(homeDir, ".codex", "sessions"),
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
      candidates.push({ mtimeMs: st.mtimeMs, provider: "codex", sessionId: sid, full });
    }
  }

  // Antigravity
  const agBrain = path.join(homeDir, ".gemini", "antigravity", "brain");
  for (const dirEntry of safeReaddir(agBrain)) {
    if (!dirEntry.isDirectory() || !SESSION_ID_RE.test(dirEntry.name)) continue;
    const full = path.join(agBrain, dirEntry.name, ".system_generated", "logs", "transcript.jsonl");
    const st = safeStat(full);
    if (st && st.mtimeMs >= cutoffMs) {
      candidates.push({ mtimeMs: st.mtimeMs, provider: "antigravity", sessionId: dirEntry.name, full });
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const { titles: codexTitles, subagentIds: codexSubagentIds } = loadCodexMeta({ homeDir });
  const agMeta = loadAntigravityMeta({ homeDir });
  const discovered = [];
  const seen = new Set();

  for (const cand of candidates) {
    const key = `${cand.provider}:${cand.sessionId}`;
    if (seen.has(key)) continue;
    if (cand.provider === "codex" && codexSubagentIds.has(cand.sessionId)) continue;
    const agInfo = cand.provider === "antigravity" ? agMeta.get(cand.sessionId) : null;
    if (agInfo && agInfo.isSubagent) continue;

    const { turns, cwd, firstUser, explicitTitle } = parseJsonlWithMeta(cand.full, {
      maxTurns: 8,
      maxCharsPerTurn: 600,
    });
    if (!turns.length) continue;
    seen.add(key);

    const workdir = cwd || (agInfo && agInfo.workdir) || homeDir;
    const repo = cwd
      ? path.basename(cwd)
      : (agInfo && agInfo.repo) || (cand.provider === "claude" ? path.basename(path.dirname(cand.full)) : "");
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
      sessionId: cand.sessionId,
      title,
      hasNativeTitle: Boolean(nativeTitle),
      repo,
      workdir,
      lastUpdated: cand.mtimeMs / 1000,
      turns,
    });
    if (discovered.length >= limit) break;
  }

  return discovered;
}

export function isRecentlyActive(filePath, { nowMs = Date.now() } = {}) {
  if (!filePath) return false;
  const st = safeStat(filePath);
  if (!st) return false;
  return (nowMs - st.mtimeMs) / 1000 < ACTIVE_WINDOW_SECONDS;
}

export function buildHandoffPrefix(originProvider, sessionId, workdir, { homeDir = os.homedir() } = {}) {
  const tpath = locateTranscript(originProvider, sessionId, { homeDir });
  const lines = [
    `[Cross-provider handoff from ${originProvider} session ${sessionId} in ${workdir}.`,
  ];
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
