/**
 * Two-tier provider/model fallback, atomic quota cooldowns, and local usage probes.
 *
 * Reads local login and quota status only and never returns secret tokens.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { detectRecentClaudeRateLimit } from "./transcripts.mjs";

export const SUPPORTED_PROVIDERS = ["antigravity", "claude", "codex"];
export const DEFAULT_WORKER_ORDER = ["antigravity", "claude", "codex"];
export const PROBE_INTERVAL_S = 86400;
export const RETRY_INTERVAL_S = 3600;

export const DEFAULT_PROVIDER_MODELS = {
  antigravity: "gemini-4-neon-high",
  claude: "claude-fable-5-2",
  codex: "gpt-6.3-astra",
};

export const DEFAULT_MODEL_FALLBACKS = {
  antigravity: ["claude-opus-5-5-high"],
  claude: ["claude-opus-5-5"],
  codex: [],
};

export const FAILOVER_ERROR_MARKERS = [
  "quota_exhausted",
  "not logged in",
  "please sign in",
  "please log in",
  "failed to authenticate",
  "authentication failed",
  "authentication required",
  "individual quota reached",
  "invalid model selection",
  "rate limit",
  "quota exceeded",
  "quota exhausted",
  "insufficient_quota",
  "workspace is out of credits",
  "unauthenticated",
  "oauth",
  "429",
  "overloaded",
  "capacity",
  "usage limit",
  "hit your fable limit",
  "hit your weekly limit",
  "no such file or directory",
  "command not found",
  "enoent",
  "antigravity_ls_address",
  "antigravity_csrf_token",
  "only available to sidecars",
  "agent executor error",
  "zero model steps",
  "resource_exhausted",
  "resourceexhausted",
];

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function whichBinary(name, envPath = process.env.PATH || "") {
  if (!name) return "";
  if (name.includes(path.sep)) return isFile(name) ? name : "";
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const cand = path.join(dir, name);
    if (isFile(cand)) return cand;
  }
  return "";
}

export function isFailoverError(exitCode, stderrOrOutput) {
  if (exitCode === 42 || exitCode === 127) return true;
  const lower = String(stderrOrOutput || "").toLowerCase();
  return FAILOVER_ERROR_MARKERS.some((marker) => lower.includes(marker));
}

export function cliFailure(events, stdout) {
  const stripped = String(stdout || "").trim();
  if (
    stripped === "QUOTA_EXHAUSTED" ||
    stripped.startsWith("⚠ agent executor error:") ||
    stripped.startsWith("Status: UNAUTHENTICATED")
  ) {
    return stripped;
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event.type === "turn.completed") break;
    const status = String(event.status || "").toLowerCase();
    if (
      event.is_error ||
      event.error ||
      event.type === "turn.failed" ||
      event.type === "error" ||
      status === "error" ||
      status === "failed"
    ) {
      return String(event.error || event.result || event.message || "agent executor error");
    }
  }
  return "";
}

export function modelSteps(chain, primary, fallbacks) {
  const steps = [];
  for (const provider of chain) {
    const seen = new Set();
    const candidates = [primary[provider] || "", ...(fallbacks[provider] || [])];
    let idx = 0;
    for (const model of candidates) {
      if (seen.has(model)) continue;
      seen.add(model);
      const healthKey = idx === 0 ? provider : `${provider}/${model}`;
      steps.push({ provider, model, healthKey });
      idx += 1;
    }
  }
  return steps;
}

export class ProviderHealth {
  constructor(filePath, { probeIntervalS = PROBE_INTERVAL_S, retryIntervalS = RETRY_INTERVAL_S } = {}) {
    this.filePath = filePath;
    this.probeIntervalS = probeIntervalS;
    this.retryIntervalS = retryIntervalS;
    this.records = this._read();
  }

  _read() {
    try {
      const data = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (!data || typeof data !== "object") return {};
      const out = {};
      for (const [k, v] of Object.entries(data)) {
        if (v && typeof v === "object" && typeof v.checked === "number" && typeof v.ok === "boolean") {
          out[k] = { ...v };
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  observe(key, ok, { reason = "", nowS = Date.now() / 1000 } = {}) {
    const entry = { ok: Boolean(ok), checked: nowS };
    if (reason && !ok) entry.reason = String(reason).slice(0, 200);
    this.records = { ...this.records, ...this._read(), [key]: entry };
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.records, null, 2), "utf8");
      fs.renameSync(tmp, this.filePath);
    } catch {
      // ignore non-writable cache path
    }
  }

  due(key, nowS = Date.now() / 1000) {
    const rec = this.records[key];
    if (!rec) return true;
    const interval = rec.ok ? this.probeIntervalS : this.retryIntervalS;
    return nowS - rec.checked >= interval;
  }

  cooldownRemainingS(key, nowS = Date.now() / 1000) {
    const rec = this.records[key];
    if (!rec || rec.ok) return 0;
    return Math.max(0, Math.floor(this.retryIntervalS - (nowS - rec.checked)));
  }

  available(keys, nowS = Date.now() / 1000) {
    const ready = keys.filter((k) => (this.records[k] && this.records[k].ok) || this.due(k, nowS));
    return ready.length ? ready : [...keys];
  }

  stateLabel(key, nowS = Date.now() / 1000) {
    const rec = this.records[key];
    if (!rec) return "unknown";
    if (rec.ok) return "ok";
    return this.due(key, nowS) ? "unknown" : "cooling_down";
  }
}

function readJson(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function jwtClaims(token) {
  if (typeof token !== "string") return {};
  const parts = token.split(".");
  if (parts.length !== 3) return {};
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const parsed = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function findAgyBinary(homeDir = os.homedir()) {
  const inPath = whichBinary("agy");
  if (inPath) return inPath;
  const candidates = [
    path.join(homeDir, ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
    "/Applications/Antigravity.app/Contents/Resources/app/bin/agy",
  ];
  for (const cand of candidates) {
    if (isFile(cand)) return cand;
  }
  return "";
}

function hasMacosClaudeKeychain(execSyncFn) {
  if (process.platform !== "darwin") return false;
  const securityBin = whichBinary("security") || "/usr/bin/security";
  if (!isFile(securityBin)) return false;
  try {
    const res = execSyncFn(securityBin, ["find-generic-password", "-s", "Claude Code-credentials"], {
      encoding: "utf8",
      timeout: 5000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

function probeAgyUsage({ homeDir = os.homedir(), execSyncFn = spawnSync } = {}) {
  const agyBin = findAgyBinary(homeDir);
  if (!agyBin) {
    const cfg = readJson(path.join(homeDir, ".gemini", "config", "config.json"));
    if (Object.keys(cfg).length && isDir(path.join(homeDir, ".gemini", "antigravity"))) {
      return { loggedIn: true, groups: [], summary: "Antigravity app detected (agy CLI not in PATH)" };
    }
    return { loggedIn: false, groups: [], summary: "agy CLI not installed" };
  }
  let res;
  try {
    res = execSyncFn(agyBin, ["usage", "--json"], { encoding: "utf8", timeout: 20000 });
  } catch (err) {
    return { loggedIn: false, groups: [], summary: `agy usage failed (${err?.name || "Error"})` };
  }
  const stdout = String(res?.stdout || "");
  const stderr = String(res?.stderr || "");
  const combined = `${stdout}${stderr}`.toLowerCase();
  if (combined.includes("sign in") || combined.includes("unauthenticated")) {
    return { loggedIn: false, groups: [], summary: "signed out" };
  }
  try {
    const payload = JSON.parse(stdout || "{}");
    const groupsRaw = payload?.command?.data?.groups || [];
    const names = [];
    const parts = [];
    for (const g of groupsRaw) {
      if (!g || typeof g !== "object") continue;
      const name = String(g.name || "").trim();
      if (!name) continue;
      names.push(name);
      const pct = "remainingPercent" in g ? g.remainingPercent : g.remaining_percent;
      if (typeof pct === "number") parts.push(`${name}: ${Math.trunc(pct)}% left`);
      else parts.push(name);
    }
    if (names.length) return { loggedIn: true, groups: names, summary: parts.join("; ") };
  } catch {
    // fall through
  }
  return { loggedIn: true, groups: [], summary: "signed in (quota groups unavailable)" };
}

function hasNvmClaude(homeDir) {
  const nvmDir = path.join(homeDir, ".nvm", "versions", "node");
  if (!isDir(nvmDir)) return false;
  try {
    return fs.readdirSync(nvmDir).some((ver) => isFile(path.join(nvmDir, ver, "bin", "claude")));
  } catch {
    return false;
  }
}

const PROVIDER_CONNECT_COMMANDS = {
  antigravity: "agy login",
  claude: "claude login",
  codex: "codex login",
};

export function probeAllUsage({
  homeDir = os.homedir(),
  health = null,
  modelFallbacks = DEFAULT_MODEL_FALLBACKS,
  workerOrder = DEFAULT_WORKER_ORDER,
  execSyncFn = spawnSync,
  nowS = Date.now() / 1000,
} = {}) {
  const rankOf = (prov) => {
    const idx = workerOrder.indexOf(prov);
    return idx >= 0 ? idx + 1 : workerOrder.length + 1;
  };
  const fbStates = (provider) => {
    const out = {};
    for (const m of modelFallbacks[provider] || []) {
      out[m] = health ? health.stateLabel(`${provider}/${m}`, nowS) : "unknown";
    }
    return out;
  };

  const snapshots = [];
  for (const provider of SUPPORTED_PROVIDERS) {
    let hState = health ? health.stateLabel(provider, nowS) : "unknown";
    const cooldown = health ? health.cooldownRemainingS(provider, nowS) : 0;

    if (provider === "antigravity") {
      const installed = Boolean(
        findAgyBinary(homeDir) ||
          whichBinary("agentapi") ||
          isDir(path.join(homeDir, ".gemini", "antigravity")) ||
          isDir("/Applications/Antigravity.app"),
      );
      const { loggedIn, groups, summary: baseSummary } = probeAgyUsage({ homeDir, execSyncFn });
      const summary =
        cooldown > 0
          ? baseSummary
            ? `cooling down (${Math.floor(cooldown / 60)}m left); ${baseSummary}`
            : `cooling down (${Math.floor(cooldown / 60)}m left)`
          : baseSummary;
      snapshots.push({
        provider: "antigravity",
        installed,
        logged_in: loggedIn,
        plan: "Antigravity",
        health: hState,
        cooldown_remaining_s: cooldown,
        quota_summary: summary,
        quota_groups: groups,
        model_fallbacks: fbStates("antigravity"),
        connect_command: PROVIDER_CONNECT_COMMANDS.antigravity,
        failover_rank: rankOf("antigravity"),
      });
    } else if (provider === "claude") {
      const installed = Boolean(
        whichBinary("claude") ||
          isFile("/opt/homebrew/bin/claude") ||
          isFile(path.join(homeDir, ".local", "bin", "claude")) ||
          hasNvmClaude(homeDir),
      );
      const account = readJson(path.join(homeDir, ".claude.json")).oauthAccount || {};
      const creds = readJson(path.join(homeDir, ".claude", ".credentials.json"));
      const loggedIn = Boolean(
        (creds.claudeAiOauth && typeof creds.claudeAiOauth === "object") ||
          account.accountUuid ||
          account.organizationUuid ||
          hasMacosClaudeKeychain(execSyncFn),
      );
      const plan = String(account.organizationType || (loggedIn ? "subscription" : ""));
      const rateNote = loggedIn ? detectRecentClaudeRateLimit({ homeDir, nowMs: nowS * 1000 }) : "";
      if (rateNote && hState !== "cooling_down") hState = "cooling_down";
      const readyLabel = rateNote || (loggedIn ? "ready" : "signed out");
      const summary = cooldown > 0 ? `cooling down (${Math.floor(cooldown / 60)}m left)` : readyLabel;
      snapshots.push({
        provider: "claude",
        installed,
        logged_in: loggedIn,
        plan,
        health: hState,
        cooldown_remaining_s: cooldown,
        quota_summary: summary,
        quota_groups: [],
        model_fallbacks: fbStates("claude"),
        connect_command: PROVIDER_CONNECT_COMMANDS.claude,
        failover_rank: rankOf("claude"),
      });
    } else if (provider === "codex") {
      const installed = Boolean(
        whichBinary("codex") || isFile("/opt/homebrew/bin/codex") || isFile("/usr/local/bin/codex"),
      );
      const auth = readJson(path.join(homeDir, ".codex", "auth.json"));
      const tokens = auth.tokens && typeof auth.tokens === "object" ? auth.tokens : {};
      const claims = jwtClaims(tokens.id_token)["https://api.openai.com/auth"] || {};
      const plan = String(claims.chatgpt_plan_type || "");
      const loggedIn = Boolean(tokens.access_token || tokens.id_token);
      const readyLabel = loggedIn ? "ready" : "signed out";
      const summary = cooldown > 0 ? `cooling down (${Math.floor(cooldown / 60)}m left)` : readyLabel;
      snapshots.push({
        provider: "codex",
        installed,
        logged_in: loggedIn,
        plan,
        health: hState,
        cooldown_remaining_s: cooldown,
        quota_summary: summary,
        quota_groups: [],
        model_fallbacks: fbStates("codex"),
        connect_command: PROVIDER_CONNECT_COMMANDS.codex,
        failover_rank: rankOf("codex"),
      });
    }
  }
  return snapshots;
}
