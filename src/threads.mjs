/**
 * Local thread registry with automatic external session discovery and proactive completion/failover events.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_MODEL_FALLBACKS, DEFAULT_WORKER_ORDER, ProviderHealth, probeAllUsage } from "./health.mjs";
import { normalizeProvider, runTurnWithFailover } from "./providers.mjs";
import {
  discoverRecentSessions,
  isRecentlyActive,
  locateTranscript,
  parseJsonlTurns,
} from "./transcripts.mjs";

export class ThreadManager {
  constructor(
    repos,
    {
      stateDir = null,
      workerOrder = DEFAULT_WORKER_ORDER,
      homeDir = os.homedir(),
      commandRunner = null,
      execSyncFn = null,
      onEvent = null,
      discoverExternal = true,
    } = {},
  ) {
    this.homeDir = homeDir;
    this.stateDir = stateDir || path.join(this.homeDir, ".cache", "trelis-build");
    fs.mkdirSync(this.stateDir, { recursive: true });
    this.health = new ProviderHealth(path.join(this.stateDir, "provider_health.json"));
    this.workerOrder = workerOrder.map((p) => normalizeProvider(p));
    this.repos = new Map();
    for (const r of repos) {
      const resolved = path.resolve(r);
      const base = path.basename(resolved);
      const key = this.repos.has(base) ? `${path.basename(path.dirname(resolved))}/${base}` : base;
      this.repos.set(key, resolved);
    }
    this._threads = new Map();
    this._commandRunner = commandRunner;
    this._execSyncFn = execSyncFn;
    this.onEvent = onEvent;
    this.discoverExternal = discoverExternal;
    this._threadsFile = path.join(this.stateDir, "threads.json");
    this._loadThreads();
    if (this.discoverExternal) this.syncLocalSessions();
  }

  _loadThreads() {
    try {
      const raw = JSON.parse(fs.readFileSync(this._threadsFile, "utf8"));
      if (!Array.isArray(raw)) return;
      for (const item of raw) {
        if (!item || typeof item !== "object" || !item.thread_id) continue;
        const turns = Array.isArray(item.turns)
          ? item.turns
              .filter((t) => t && typeof t === "object" && t.text)
              .map((t) => ({ role: String(t.role || "assistant"), text: String(t.text) }))
          : [];
        this._threads.set(String(item.thread_id), {
          thread_id: String(item.thread_id),
          title: String(item.title || item.thread_id),
          repo: String(item.repo || ""),
          workdir: String(item.workdir || ""),
          provider: String(item.provider || this.workerOrder[0]),
          model: String(item.model || ""),
          session_id: String(item.session_id || ""),
          status: item.status === "running" ? "idle" : String(item.status || "idle"),
          last_updated: Number(item.last_updated || 0),
          last_error: String(item.last_error || ""),
          turns: turns.slice(-30),
          discovered: Boolean(item.discovered),
          has_native_title: item.has_native_title !== undefined ? Boolean(item.has_native_title) : !item.discovered,
          archived: Boolean(item.archived),
        });
      }
    } catch {
      // ignore missing or malformed cache
    }
  }

  _saveThreads() {
    const payload = Array.from(this._threads.values()).map((th) => ({
      ...th,
      turns: th.turns.slice(-30),
    }));
    try {
      const tmp = `${this._threadsFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
      fs.renameSync(tmp, this._threadsFile);
    } catch {
      // ignore
    }
  }

  _toSummary(th) {
    const tpath = th.session_id ? locateTranscript(th.provider, th.session_id, { homeDir: this.homeDir }) : null;
    const recent = th.status === "running" || isRecentlyActive(tpath);
    const snippet = th.turns.length ? th.turns[th.turns.length - 1].text.slice(0, 180) : "";
    return {
      thread_id: th.thread_id,
      title: th.title,
      repo: th.repo,
      workdir: th.workdir,
      provider: th.provider,
      model: th.model,
      session_id: th.session_id,
      status: th.status,
      last_updated: th.last_updated,
      last_snippet: snippet,
      active_recently: recent,
      has_native_title: Boolean(th.has_native_title),
    };
  }

  syncLocalSessions({ maxAgeHours = 24, limit = 12 } = {}) {
    const discovered = discoverRecentSessions({ homeDir: this.homeDir, maxAgeHours, limit });
    const bySession = new Map();
    for (const th of this._threads.values()) {
      if (th.session_id) bySession.set(`${th.provider}:${th.session_id}`, th);
    }
    let added = 0;
    for (const item of discovered) {
      const key = `${item.provider}:${item.sessionId}`;
      const existing = bySession.get(key);
      if (existing) {
        if (item.lastUpdated > existing.last_updated) {
          existing.last_updated = item.lastUpdated;
          existing.turns = [...item.turns];
        }
        if (existing.discovered && item.title && item.title !== existing.title) {
          existing.title = item.title;
          existing.has_native_title = Boolean(item.hasNativeTitle);
        }
        continue;
      }
      let tid = `ext-${item.provider.slice(0, 2)}-${item.sessionId.slice(0, 6)}`;
      if (this._threads.has(tid)) {
        tid = `ext-${item.provider.slice(0, 2)}-${crypto.randomBytes(3).toString("hex")}`;
      }
      this._threads.set(tid, {
        thread_id: tid,
        title: item.title,
        repo: item.repo,
        workdir: item.workdir,
        provider: item.provider,
        model: "",
        session_id: item.sessionId,
        status: "idle",
        last_updated: item.lastUpdated,
        last_error: "",
        turns: [...item.turns],
        discovered: true,
        has_native_title: Boolean(item.hasNativeTitle),
        archived: false,
      });
      added += 1;
    }
    return added;
  }

  async _emit(payload) {
    if (this.onEvent) {
      try {
        await this.onEvent(payload);
      } catch {
        // ignore event delivery error
      }
    }
  }

  _resolveRepo(repo) {
    if (!this.repos.size) throw new Error("No repositories registered with this runner.");
    if (!repo) {
      const [name, repoPath] = this.repos.entries().next().value;
      return { name, repoPath };
    }
    if (this.repos.has(repo)) return { name: repo, repoPath: this.repos.get(repo) };
    const low = String(repo).trim().toLowerCase();
    for (const [name, repoPath] of this.repos.entries()) {
      if (name.toLowerCase() === low || repoPath.toLowerCase().endsWith(low)) {
        return { name, repoPath };
      }
    }
    throw new Error(`Unknown repo "${repo}". Registered repos: ${Array.from(this.repos.keys()).join(", ")}`);
  }

  resolveThread(threadRef) {
    const ref = String(threadRef || "").trim();
    if (this._threads.has(ref)) return this._threads.get(ref);
    const low = ref.toLowerCase();
    const matches = Array.from(this._threads.values()).filter(
      (th) => th.thread_id.toLowerCase().startsWith(low) || th.title.toLowerCase().includes(low),
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const names = matches
        .slice(0, 4)
        .map((m) => `${m.title} (${m.thread_id})`)
        .join(", ");
      throw new Error(`Ambiguous thread "${threadRef}"; matches: ${names}`);
    }
    throw new Error(`Thread not found: "${threadRef}"`);
  }

  listRepos() {
    return Array.from(this.repos.entries()).map(([name, repoPath]) => ({ name, path: repoPath }));
  }

  listThreads() {
    if (this.discoverExternal) this.syncLocalSessions();
    return Array.from(this._threads.values())
      .filter((t) => !t.archived)
      .sort((a, b) => b.last_updated - a.last_updated)
      .map((t) => this._toSummary(t));
  }

  getUsage() {
    const opts = { homeDir: this.homeDir, health: this.health, modelFallbacks: DEFAULT_MODEL_FALLBACKS };
    if (this._execSyncFn) opts.execSyncFn = this._execSyncFn;
    return probeAllUsage(opts);
  }

  createThread({ title = "", repo = null, provider = null, model = null } = {}) {
    const { name: repoName, repoPath } = this._resolveRepo(repo);
    const chosenProvider = normalizeProvider(provider, this.workerOrder[0]);
    const tid = `th-${crypto.randomBytes(4).toString("hex")}`;
    const th = {
      thread_id: tid,
      title: String(title || "").trim() || `${repoName} thread`,
      repo: repoName,
      workdir: repoPath,
      provider: chosenProvider,
      model: String(model || "").trim(),
      session_id: "",
      status: "idle",
      last_updated: Date.now() / 1000,
      last_error: "",
      turns: [],
      discovered: false,
      has_native_title: true,
      archived: false,
    };
    this._threads.set(tid, th);
    this._saveThreads();
    return this._toSummary(th);
  }

  async sendTurn(
    threadRef,
    message,
    { provider = null, model = null, allowFallback = true, emitCompletion = false } = {},
  ) {
    const th = this.resolveThread(threadRef);
    const requestedProvider = provider ? normalizeProvider(provider) : th.provider;
    th.status = "running";
    th.last_updated = Date.now() / 1000;
    th.turns.push({ role: "user", text: message });
    this._saveThreads();

    const opts = {
      workdir: th.workdir,
      preferredProvider: requestedProvider,
      preferredModel: model || th.model || null,
      allowFallback,
      workerOrder: this.workerOrder,
      sessionId: th.session_id || null,
      sessionProvider: th.session_id ? th.provider : null,
      title: th.title,
      health: this.health,
      homeDir: this.homeDir,
    };
    if (this._commandRunner) opts.runner = this._commandRunner;

    const result = await runTurnWithFailover(message, opts);
    th.provider = result.provider;
    if (result.model) th.model = result.model;
    if (result.session_id) th.session_id = result.session_id;
    th.last_updated = Date.now() / 1000;

    if (result.ok) {
      th.status = "idle";
      th.last_error = "";
      if (result.reply_text) th.turns.push({ role: "assistant", text: result.reply_text });
    } else {
      th.status = "error";
      th.last_error = result.error || "Turn failed";
    }
    this._saveThreads();

    if (result.handed_off_from) {
      await this._emit({
        event: "thread.failover",
        thread_id: th.thread_id,
        title: th.title,
        from: result.handed_off_from,
        to_provider: result.provider,
        to_model: result.model,
      });
    }
    if (emitCompletion) {
      await this._emit({
        event: "thread.completed",
        thread_id: th.thread_id,
        title: th.title,
        provider: result.provider,
        ok: result.ok,
        summary: (result.ok ? result.reply_text : result.error || "Turn failed").slice(0, 240),
      });
    }

    return { thread: this._toSummary(th), turn: result };
  }

  async injectMessage(threadRef, message, { provider = null, model = null, allowFallback = true } = {}) {
    const th = this.resolveThread(threadRef);
    void this.sendTurn(th.thread_id, message, {
      provider,
      model,
      allowFallback,
      emitCompletion: true,
    }).catch(() => {});
    return {
      injected: true,
      thread_id: th.thread_id,
      title: th.title,
      provider: provider ? normalizeProvider(provider) : th.provider,
      status: "running",
    };
  }

  inspectThread(threadRef, { maxTurns = 12 } = {}) {
    const th = this.resolveThread(threadRef);
    const tpath = th.session_id ? locateTranscript(th.provider, th.session_id, { homeDir: this.homeDir }) : null;
    const diskTurns = tpath ? parseJsonlTurns(tpath, { maxTurns }) : [];
    const turns = diskTurns.length ? diskTurns : th.turns.slice(-maxTurns);
    return {
      thread: this._toSummary(th),
      transcript_path: tpath || "",
      turns,
      last_error: th.last_error,
    };
  }

  setThreadProvider(threadRef, provider, { model = "" } = {}) {
    const th = this.resolveThread(threadRef);
    const prev = th.provider;
    th.provider = normalizeProvider(provider);
    if (model) th.model = model.trim();
    else if (th.provider !== prev) th.model = "";
    th.last_updated = Date.now() / 1000;
    this._saveThreads();
    return this._toSummary(th);
  }

  renameThread(threadRef, newTitle) {
    const th = this.resolveThread(threadRef);
    const cleaned = String(newTitle || "").trim();
    if (!cleaned) throw new Error("New thread title cannot be empty.");
    th.title = cleaned;
    th.discovered = false;
    th.has_native_title = true;
    th.last_updated = Date.now() / 1000;
    this._saveThreads();
    return this._toSummary(th);
  }

  archiveThread(threadRef) {
    const th = this.resolveThread(threadRef);
    th.archived = true;
    th.last_updated = Date.now() / 1000;
    this._saveThreads();
    return { archived: true, thread_id: th.thread_id, title: th.title };
  }
}
