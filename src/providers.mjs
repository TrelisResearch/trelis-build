/**
 * Subscription-first CLI adapters for Antigravity, Claude Code, and OpenAI Codex.
 *
 * Strips pay-as-you-go API keys so coding turns always use local subscriptions,
 * supports explicit user provider/model choice, and runs two-tier failover with transcript handoff.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_MODEL_FALLBACKS,
  DEFAULT_PROVIDER_MODELS,
  DEFAULT_WORKER_ORDER,
  SUPPORTED_PROVIDERS,
  cliFailure,
  findAgyBinary,
  isFailoverError,
  modelSteps,
  whichBinary,
} from "./health.mjs";
import { buildHandoffPrefix, locateTranscript } from "./transcripts.mjs";

export const SUBSCRIPTION_STRIPPED_ENV_VARS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
];

const PROVIDER_ALIASES = {
  antigravity: "antigravity",
  agy: "antigravity",
  ag: "antigravity",
  gemini: "antigravity",
  claude: "claude",
  "claude-code": "claude",
  anthropic: "claude",
  codex: "codex",
  openai: "codex",
};

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const SESSION_KEY_RE = /"(?:conversationId|conversation_id|session_id|thread_id)"\s*:\s*"([^"\s]+)"/;

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function normalizeProvider(name, fallback = DEFAULT_WORKER_ORDER[0]) {
  const raw = String(name || "").trim().toLowerCase();
  if (!raw) return fallback;
  const resolved = PROVIDER_ALIASES[raw];
  if (!resolved) {
    throw new Error(`Unsupported provider "${name}"; expected one of ${SUPPORTED_PROVIDERS.join(", ")}`);
  }
  return resolved;
}

export function buildFailoverChain(
  preferredProvider = null,
  { workerOrder = DEFAULT_WORKER_ORDER, allowFallback = true } = {},
) {
  const chain = [];
  if (preferredProvider) {
    const pinned = normalizeProvider(preferredProvider);
    if (!allowFallback) return [pinned];
    chain.push(pinned);
  }
  for (const prov of workerOrder) {
    const norm = normalizeProvider(prov);
    if (!chain.includes(norm)) chain.push(norm);
  }
  return chain.length ? chain : [...DEFAULT_WORKER_ORDER];
}

export function isAntigravitySidecarAvailable(env = process.env) {
  return Boolean(String(env?.ANTIGRAVITY_LS_ADDRESS || "").trim());
}

export function resolveProviderBinary(provider, { homeDir = os.homedir(), env = process.env } = {}) {
  const prov = normalizeProvider(provider);
  if (prov === "antigravity") {
    const explicit = String(env.BWV_ANTIGRAVITY_BIN || "").trim();
    if (explicit) return explicit;
    const defaultAg = path.join(homeDir, ".gemini", "antigravity", "bin", "agentapi");
    const agentApi =
      whichBinary("agentapi", env.PATH) ||
      (isFile(defaultAg) ? defaultAg : "") ||
      String(env.ANTIGRAVITY_AGENTAPI_EXE || "").trim();
    if (isAntigravitySidecarAvailable(env) && agentApi) {
      return agentApi;
    }
    return findAgyBinary(homeDir) || agentApi || "agy";
  }
  if (prov === "codex") {
    return (
      String(env.BWV_CODEX_BIN || "").trim() ||
      whichBinary("codex", env.PATH) ||
      (isFile("/opt/homebrew/bin/codex") ? "/opt/homebrew/bin/codex" : "") ||
      "/usr/local/bin/codex"
    );
  }
  const envBin = String(env.BWV_CLAUDE_BIN || "").trim();
  if (envBin) return envBin;
  const found = whichBinary("claude", env.PATH);
  if (found) return found;
  if (isFile("/opt/homebrew/bin/claude")) return "/opt/homebrew/bin/claude";
  if (isFile(path.join(homeDir, ".local", "bin", "claude"))) return path.join(homeDir, ".local", "bin", "claude");
  const nvmDir = path.join(homeDir, ".nvm", "versions", "node");
  try {
    const versions = fs.readdirSync(nvmDir).sort().reverse();
    for (const v of versions) {
      const cand = path.join(nvmDir, v, "bin", "claude");
      if (isFile(cand)) return cand;
    }
  } catch {
    // ignore
  }
  return "claude";
}

export function buildSubscriptionEnv(
  provider,
  { baseEnv = process.env, executable = "", homeDir = os.homedir() } = {},
) {
  const prov = normalizeProvider(provider);
  const env = { ...baseEnv };
  for (const key of SUBSCRIPTION_STRIPPED_ENV_VARS) delete env[key];
  const pathParts = String(env.PATH || "")
    .split(path.delimiter)
    .filter(Boolean);
  const extraDirs = [];
  if (executable && path.isAbsolute(executable)) extraDirs.push(path.dirname(executable));
  extraDirs.push(path.join(homeDir, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin");
  for (const dir of extraDirs) {
    if (dir && !pathParts.includes(dir)) pathParts.unshift(dir);
  }
  if (pathParts.length) env.PATH = pathParts.join(path.delimiter);
  env.BWV_AGENT_PROVIDER = prov;
  return env;
}

function iterJsonDicts(text) {
  const raw = String(text || "").trim();
  if (!raw) return [];
  if (raw.startsWith("{")) {
    try {
      const whole = JSON.parse(raw);
      if (whole && typeof whole === "object" && !Array.isArray(whole)) return [whole];
    } catch {
      // fall through to JSONL
    }
  }
  const out = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) out.push(obj);
    } catch {
      // ignore non-JSON line
    }
  }
  return out;
}

export function parseSessionId(stdout) {
  for (const obj of iterJsonDicts(stdout)) {
    for (const key of ["session_id", "thread_id", "conversation_id", "conversationId"]) {
      if (typeof obj[key] === "string" && obj[key].trim()) return obj[key].trim();
    }
  }
  const keyed = SESSION_KEY_RE.exec(stdout || "");
  if (keyed) return keyed[1].trim();
  const uuid = UUID_RE.exec(stdout || "");
  return uuid ? uuid[0] : null;
}

export function extractReplyText(provider, stdout, { sessionId = "" } = {}) {
  const raw = String(stdout || "").trim();
  const prov = normalizeProvider(provider);
  if (!raw) return "";
  const events = iterJsonDicts(raw);
  if (prov === "codex") {
    const messages = [];
    for (const obj of events) {
      const item = obj.item;
      if (
        item &&
        typeof item === "object" &&
        ["agent_message", "assistant_message", "message"].includes(item.type) &&
        typeof item.text === "string" &&
        item.text.trim()
      ) {
        messages.push(item.text.trim());
      } else if (obj.type === "result" && typeof obj.result === "string" && obj.result.trim()) {
        messages.push(obj.result.trim());
      }
    }
    if (messages.length) return messages[messages.length - 1];
  } else if (prov === "claude") {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (typeof events[i].result === "string" && events[i].result.trim()) return events[i].result.trim();
    }
  } else if (prov === "antigravity") {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      for (const key of ["reply", "result", "text", "message"]) {
        if (typeof ev[key] === "string" && ev[key].trim()) return ev[key].trim();
      }
      if (ev.response && typeof ev.response === "object") {
        if (ev.response.sendMessage && typeof ev.response.sendMessage === "object") {
          const sentText = String(ev.response.sendMessage.content || "")
            .replace(/\s+/g, " ")
            .trim();
          if (sentText) {
            const preview = sentText.length > 80 ? `${sentText.slice(0, 77).trimEnd()}...` : sentText;
            return `Sent: ${preview}`;
          }
          return "Sent to Antigravity App.";
        }
        if (ev.response.newConversation && typeof ev.response.newConversation === "object") {
          return "Started conversation in Antigravity App.";
        }
      }
    }
    const cid = parseSessionId(raw) || sessionId;
    if (cid && raw === cid) return `Dispatched on Antigravity (thread ${cid.slice(0, 8)}).`;
  }
  if (events.length && events.some((e) => e.type)) return "";
  return raw;
}

export function buildProviderCommand(
  provider,
  prompt,
  { executable, sessionId = null, title = "", model = null, project = "" } = {},
) {
  const prov = normalizeProvider(provider);
  const chosenModel = String(model || DEFAULT_PROVIDER_MODELS[prov] || "").trim();
  if (prov === "antigravity") {
    const base = path.basename(executable);
    if (base === "agy") {
      const args = ["-p", "--output-format", "json"];
      if (chosenModel) args.push("--model", chosenModel);
      if (sessionId) args.push("--conversation", sessionId);
      else if (project) args.push("--project", project);
      args.push(prompt);
      return [executable, args];
    }
    const prefix = base === "language_server" ? ["agentapi"] : [];
    if (sessionId) {
      return [executable, [...prefix, "send-message", "--as-user", `--model=${chosenModel}`, "--", sessionId, prompt]];
    }
    const args = [...prefix, "new-conversation", `--model=${chosenModel}`];
    if (title) args.push(`--title=${title}`);
    args.push("--", prompt);
    return [executable, args];
  }
  if (prov === "codex") {
    if (sessionId) return [executable, ["exec", "resume", "--json", sessionId, prompt]];
    const args = ["exec", "--json"];
    if (chosenModel) args.push("--model", chosenModel);
    args.push(prompt);
    return [executable, args];
  }
  const args = ["-p", "--output-format", "json"];
  if (chosenModel) args.push("--model", chosenModel);
  if (sessionId) args.push("--resume", sessionId);
  args.push(prompt);
  return [executable, args];
}

export function runCodexAppServerTurn(
  exe,
  prompt,
  {
    cwd,
    env,
    timeoutMs = 600_000,
    sessionId = null,
    title = "",
    model = null,
    spawnFn = spawn,
  } = {},
) {
  return new Promise((resolve) => {
    let stderr = "";
    let settled = false;
    let buf = "";
    let nextId = 1;
    let activeSid = sessionId || "";
    let activeTurnId = "";
    let answer = "";
    let stage = "init";
    let pendingId = 0;
    let child = null;

    const finish = (exitCode, stdout = "", errMsg = "", { fallbackToExec = false } = {}) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const finalize = () =>
        resolve({
          exitCode,
          stdout,
          stderr: errMsg ? `${stderr}\n${errMsg}`.trim() : stderr.trim(),
          fallbackToExec,
        });
      if (!child || child.exitCode !== null || child.signalCode !== null) {
        finalize();
        return;
      }
      let done = false;
      const doneOnce = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        finalize();
      };
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        doneOnce();
      }, 2000);
      child.once("close", doneOnce);
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      if (exitCode !== 0) {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
    };

    try {
      child = spawnFn(exe, ["app-server", "--stdio"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      return finish(127, "", err instanceof Error ? err.message : String(err), { fallbackToExec: true });
    }

    const send = (msg) => {
      try {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      } catch {
        // handled by close/error
      }
    };

    const sendRpc = (method, params) => {
      const id = nextId++;
      pendingId = id;
      send({ id, method, params });
      return id;
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(124, "", `Timed out after ${Math.round(timeoutMs / 1000)}s`);
    }, timeoutMs);

    const handleMessage = (msg) => {
      if (!msg || typeof msg !== "object") return;
      // Headless turn must never block waiting on an interactive UI approval modal.
      if ("id" in msg && typeof msg.method === "string") {
        send({ id: msg.id, error: { code: -32601, message: "Interactive request unavailable" } });
        return;
      }

      if ("id" in msg && msg.id === pendingId) {
        if (msg.error) {
          const errText = String(msg.error.message || JSON.stringify(msg.error));
          const isWriterConflict = /active writer/i.test(errText);
          const canFallback = !isWriterConflict && (stage === "init" || (stage === "thread" && Boolean(sessionId)));
          return finish(1, "", errText, { fallbackToExec: canFallback });
        }
        const res = msg.result || {};
        if (stage === "init") {
          send({ method: "initialized" });
          const options = {
            cwd: String(cwd),
            sandbox: "workspace-write",
            approvalPolicy: "on-request",
            approvalsReviewer: "auto_review",
          };
          if (model) options.model = String(model).trim();
          stage = "thread";
          if (sessionId) {
            sendRpc("thread/resume", { threadId: sessionId, excludeTurns: true, ...options });
          } else {
            sendRpc("thread/start", { ephemeral: false, ...options });
          }
          return;
        }
        if (stage === "thread") {
          activeSid = String(res?.thread?.id || activeSid || "");
          if (!activeSid) {
            return finish(1, "", "Codex app-server returned no thread id", { fallbackToExec: true });
          }
          stage = "turn_start";
          sendRpc("turn/start", { threadId: activeSid, input: [{ type: "text", text: prompt }] });
          return;
        }
        if (stage === "turn_start") {
          activeTurnId = String(res?.turn?.id || "");
          stage = "streaming";
          pendingId = 0;
          if (!sessionId && title && title.trim()) {
            send({ id: nextId++, method: "thread/name/set", params: { threadId: activeSid, name: title.trim() } });
          }
          return;
        }
      }

      if (stage !== "turn_start" && stage !== "streaming") return;
      const method = msg.method;
      const params = msg.params && typeof msg.params === "object" ? msg.params : {};
      if (activeSid && params.threadId && params.threadId !== activeSid) return;

      if (method === "item/completed") {
        if (!activeTurnId || !params.turnId || params.turnId === activeTurnId) {
          const item = params.item;
          if (item && item.type === "agentMessage" && item.phase !== "commentary" && typeof item.text === "string") {
            answer = item.text;
          }
        }
      } else if (method === "turn/completed") {
        const turn = params.turn || {};
        if (activeTurnId && turn.id && turn.id !== activeTurnId) return;
        if (turn.status && turn.status !== "completed") {
          const errMsg = String(turn?.error?.message || "Codex turn interrupted");
          return finish(1, "", errMsg);
        }
        const payload = JSON.stringify({ type: "result", session_id: activeSid, result: answer });
        return finish(0, payload, "");
      }
    };

    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          try {
            handleMessage(JSON.parse(line));
          } catch {
            // ignore non-JSON log lines
          }
        }
        idx = buf.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      finish(127, "", err instanceof Error ? err.message : String(err), { fallbackToExec: stage === "init" });
    });
    child.on("close", (code) => {
      const canFallback = stage === "init" || (stage === "thread" && Boolean(sessionId));
      finish(
        typeof code === "number" && code !== 0 ? code : 1,
        "",
        stderr || "Codex app-server stopped before completing the turn",
        { fallbackToExec: canFallback },
      );
    });

    sendRpc("initialize", { clientInfo: { name: "trelis-build", version: "0.1.17" } });
  });
}

function defaultSpawnRunner(exe, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (code, errMsg = "") => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr: errMsg ? `${stderr}\n${errMsg}`.trim() : stderr });
    };

    let child;
    try {
      child = spawn(exe, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      return finish(127, err instanceof Error ? err.message : String(err));
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(124, `Timed out after ${Math.round(timeoutMs / 1000)}s`);
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      finish(127, err instanceof Error ? err.message : String(err));
    });
    child.on("close", (code) => {
      finish(typeof code === "number" ? code : 1);
    });
  });
}

export async function runTurnWithFailover(
  prompt,
  {
    workdir,
    preferredProvider = null,
    preferredModel = null,
    allowFallback = true,
    workerOrder = DEFAULT_WORKER_ORDER,
    models = null,
    modelFallbacks = null,
    sessionId = null,
    sessionProvider = null,
    sessionSource = "",
    project = "",
    title = "",
    timeoutMs = 600_000,
    health = null,
    homeDir = os.homedir(),
    runner = defaultSpawnRunner,
    codexAppServerRunner = runCodexAppServerTurn,
    onSwitch = null,
  } = {},
) {
  const startedMs = Date.now();
  const chain = buildFailoverChain(preferredProvider, { workerOrder, allowFallback });
  const primary = {};
  for (const p of chain) primary[p] = (models && models[p]) || DEFAULT_PROVIDER_MODELS[p];
  if (preferredProvider && preferredModel) {
    primary[normalizeProvider(preferredProvider)] = preferredModel.trim();
  }

  const effectiveFallbacks = !allowFallback
    ? Object.fromEntries(chain.map((p) => [p, []]))
    : modelFallbacks || DEFAULT_MODEL_FALLBACKS;
  const steps = modelSteps(chain, primary, effectiveFallbacks);
  const readyKeys =
    health && allowFallback ? health.available(steps.map((s) => s.healthKey)) : steps.map((s) => s.healthKey);
  const planned = steps.filter((s) => readyKeys.includes(s.healthKey));
  const runSteps = planned.length ? planned : steps;

  const originProvider = sessionProvider
    ? normalizeProvider(sessionProvider)
    : sessionId
      ? chain[0]
      : "";
  const attempted = [];
  let lastError = "No provider attempted";

  for (let idx = 0; idx < runSteps.length; idx += 1) {
    const { provider, model, healthKey } = runSteps[idx];
    const exe = resolveProviderBinary(provider, { homeDir });
    if (
      provider === "antigravity" &&
      sessionSource === "app" &&
      !isAntigravitySidecarAvailable()
    ) {
      return {
        provider,
        model,
        session_id: sessionId || "",
        reply_text: "",
        workdir,
        exit_code: 127,
        error:
          "Cannot inject into an Antigravity App conversation while trelis-build runs outside the Antigravity App. Run 'npx trelis-build install' to install it as an Antigravity sidecar.",
        attempts: [...attempted, `${provider}/${model}`],
        handed_off_from: "",
        duration_s: (Date.now() - startedMs) / 1000,
        ok: false,
      };
    }
    const sameSession = Boolean(sessionId && provider === originProvider);
    const activeSid = sameSession ? sessionId : null;
    let effectivePrompt = prompt;
    let handedOffFrom = "";
    if (sessionId && !sameSession && originProvider) {
      effectivePrompt = buildHandoffPrefix(originProvider, sessionId, workdir, { homeDir }) + prompt;
      handedOffFrom = `${originProvider}:${sessionId}`;
    }

    if (idx > 0 && onSwitch) onSwitch(provider, model, lastError);

    const env = buildSubscriptionEnv(provider, { executable: exe, homeDir });
    const [cmdExe, cmdArgs] = buildProviderCommand(provider, effectivePrompt, {
      executable: exe,
      sessionId: activeSid,
      title,
      model,
      project,
    });
    if (provider === "claude" && sessionId && !sameSession && originProvider) {
      const tpath = locateTranscript(originProvider, sessionId, { homeDir });
      if (tpath) cmdArgs.unshift("--allowedTools", `Read(/${tpath})`);
    }

    attempted.push(`${provider}/${model}`);
    let proc;
    if (provider === "codex" && runner === defaultSpawnRunner && codexAppServerRunner) {
      proc = await codexAppServerRunner(exe, effectivePrompt, {
        cwd: workdir,
        env,
        timeoutMs,
        sessionId: activeSid,
        title,
        model,
      });
      if (proc?.fallbackToExec) {
        proc = await runner(cmdExe, cmdArgs, { cwd: workdir, env, timeoutMs });
      }
    } else {
      proc = await runner(cmdExe, cmdArgs, { cwd: workdir, env, timeoutMs });
    }
    const stdout = String(proc?.stdout || "");
    const stderr = String(proc?.stderr || "");
    const exitCode = typeof proc?.exitCode === "number" ? proc.exitCode : 1;
    const events = iterJsonDicts(stdout);
    const structuredError = cliFailure(events, stdout);
    const combinedErr = [structuredError, stderr, exitCode !== 0 ? stdout : ""].filter(Boolean).join("\n").trim();

    if (exitCode === 0 && !structuredError) {
      if (health) health.observe(healthKey, true);
      const parsedSid = parseSessionId(stdout) || activeSid || "";
      const reply = extractReplyText(provider, stdout, { sessionId: parsedSid });
      return {
        provider,
        model,
        session_id: parsedSid,
        reply_text: reply,
        workdir,
        exit_code: 0,
        error: null,
        attempts: attempted,
        handed_off_from: handedOffFrom,
        duration_s: (Date.now() - startedMs) / 1000,
        ok: true,
      };
    }

    lastError = (combinedErr || `Exit code ${exitCode}`).slice(0, 500);
    const failover = isFailoverError(exitCode, combinedErr);
    if (failover && health) health.observe(healthKey, false, { reason: lastError });
    if (!failover || !allowFallback || idx === runSteps.length - 1) {
      return {
        provider,
        model,
        session_id: activeSid || "",
        reply_text: extractReplyText(provider, stdout),
        workdir,
        exit_code: exitCode || 1,
        error: lastError,
        attempts: attempted,
        handed_off_from: handedOffFrom,
        duration_s: (Date.now() - startedMs) / 1000,
        ok: false,
      };
    }
  }

  return {
    provider: chain[0],
    model: primary[chain[0]] || "",
    session_id: "",
    reply_text: "",
    workdir,
    exit_code: 1,
    error: lastError,
    attempts: attempted,
    handed_off_from: "",
    duration_s: (Date.now() - startedMs) / 1000,
    ok: false,
  };
}
