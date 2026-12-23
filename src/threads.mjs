/**
 * Local thread registry with automatic external session discovery, disk search,
 * Antigravity project mapping, folder inspection, and proactive completion/failover events.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_MODEL_FALLBACKS, DEFAULT_WORKER_ORDER, ProviderHealth, probeAllUsage } from "./health.mjs";
import { normalizeProvider, runTurnWithFailover } from "./providers.mjs";
import { listRepoFolders } from "./repos.mjs";
import { isAntigravityArchived, loadAntigravityProjects } from "./titles.mjs";
import {
  discoverRecentSessions,
  isEphemeralWorkdir,
  isRecentlyActive,
  locateTranscript,
  parseJsonlTurns,
  searchDiskSessions,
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
        if (item.discovered && isEphemeralWorkdir(item.workdir)) continue;
        const turns = Array.isArray(item.turns)
          ? item.turns
              .filter((t) => t && typeof t === "object" && t.text)
              .map((t) => ({ role: String(t.role || "assistant"), text: String(t.text) }))
          : [];
        this._threads.set(String(item.thread_id), {
          thread_id: String(item.thread_id),
          title: String(item.title || item.thread_id),
          project: String(item.project || ""),
          workspaces: Array.isArray(item.workspaces) ? item.workspaces.map(String) : [],
          repo: String(item.repo || ""),
          workdir: String(item.workdir || ""),
          provider: String(item.provider || this.workerOrder[0]),
          source: String(item.source || "cli"),
          model: String(item.model || ""),
          session_id: String(item.session_id || ""),
          status: ["running", "error"].includes(String(item.status || "")) ? "idle" : String(item.status || "idle"),
          last_updated: Number(item.last_updated || 0),
          last_error: item.status === "error" ? "" : String(item.last_error || ""),
          turns: turns.slice(-30),
          discovered: Boolean(item.discovered),
          has_native_title: item.has_native_title !== undefined ? Boolean(item.has_native_title) : !item.discovered,
          archived: Boolean(item.archived),
          archivedLocally: Boolean(item.archivedLocally),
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
      project: th.project || "",
      workspaces: Array.isArray(th.workspaces) ? th.workspaces : [],
      repo: th.repo,
      workdir: th.workdir,
      provider: th.provider,
      source: th.source || "cli",
      model: th.model,
      session_id: th.session_id,
      status: th.status,
      last_updated: th.last_updated,
      last_snippet: snippet,
      active_recently: recent,
      has_native_title: Boolean(th.has_native_title),
      archived: Boolean(th.archived),
    };
  }

  _archivedSessionKeys() {
    const keys = new Set();
    for (const th of this._threads.values()) {
      if (th.archived && th.session_id) {
        keys.add(`${th.provider}:${th.session_id}`);
      }
    }
    return keys;
  }

  _upsertDiscoveredItem(item, bySession) {
    const key = `${item.provider}:${item.sessionId}`;
    const existing = bySession.get(key);
    if (existing) {
      if (item.lastUpdated > existing.last_updated) {
        existing.last_updated = item.lastUpdated;
        if (item.turns && item.turns.length) existing.turns = [...item.turns];
        if (existing.status === "error") {
          existing.status = "idle";
          existing.last_error = "";
        }
      }
      if (item.project && !existing.project) existing.project = item.project;
      if (item.workspaces && item.workspaces.length) existing.workspaces = [...item.workspaces];
      if (item.project && existing.discovered) existing.repo = item.project;
      if (item.source) existing.source = item.source;
      if (existing.discovered && item.title && item.title !== existing.title) {
        existing.title = item.title;
        existing.has_native_title = Boolean(item.hasNativeTitle);
      }
      if (item.archived !== undefined && !existing.archivedLocally) {
        existing.archived = Boolean(item.archived);
      }
      return { thread: existing, added: false };
    }

    let tid = `ext-${item.provider.slice(0, 2)}-${item.sessionId.slice(0, 6)}`;
    if (this._threads.has(tid)) {
      tid = `ext-${item.provider.slice(0, 2)}-${crypto.randomBytes(3).toString("hex")}`;
    }
    const created = {
      thread_id: tid,
      title: item.title,
      project: item.project || "",
      workspaces: Array.isArray(item.workspaces) ? [...item.workspaces] : [],
      repo: item.repo,
      workdir: item.workdir,
      provider: item.provider,
      source: item.source || "cli",
      model: "",
      session_id: item.sessionId,
      status: "idle",
      last_updated: item.lastUpdated,
      last_error: "",
      turns: Array.isArray(item.turns) ? [...item.turns] : [],
      discovered: true,
      has_native_title: Boolean(item.hasNativeTitle),
      archived: Boolean(item.archived),
      archivedLocally: false,
    };
    this._threads.set(tid, created);
    bySession.set(key, created);
    return { thread: created, added: true };
  }

  syncLocalSessions({ maxAgeHours = 72, limit = 40, includeArchived = false } = {}) {
    const excludeSessionKeys = this._archivedSessionKeys();
    const discovered = discoverRecentSessions({
      homeDir: this.homeDir,
      maxAgeHours,
      limit,
      excludeSessionKeys,
      includeArchived,
    });
    const bySession = new Map();
    for (const th of this._threads.values()) {
      if (th.session_id) bySession.set(`${th.provider}:${th.session_id}`, th);
    }
    let added = 0;
    for (const item of discovered) {
      const res = this._upsertDiscoveredItem(item, bySession);
      if (res.added) added += 1;
    }
    // Reflect Antigravity desktop archive changes live on already-cached threads.
    for (const th of this._threads.values()) {
      if (th.provider === "antigravity" && th.session_id && !th.archivedLocally) {
        const store = th.source === "cli" ? "antigravity-cli" : "antigravity";
        th.archived = isAntigravityArchived(th.session_id, { homeDir: this.homeDir, store });
      }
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

  listProjects() {
    return loadAntigravityProjects({ homeDir: this.homeDir }).list;
  }

  _resolveRepo(repo) {
    if (!repo) {
      if (!this.repos.size) throw new Error("No repositories registered with this runner.");
      const [name, repoPath] = this.repos.entries().next().value;
      return { name, repoPath, project: "" };
    }
    if (this.repos.has(repo)) return { name: repo, repoPath: this.repos.get(repo), project: "" };
    const low = String(repo).trim().toLowerCase();
    for (const [name, repoPath] of this.repos.entries()) {
      if (name.toLowerCase() === low || repoPath.toLowerCase().endsWith(low)) {
        return { name, repoPath, project: "" };
      }
    }
    // Also match Antigravity project names (e.g. `trelis-dialt` -> its primary git folder).
    for (const proj of this.listProjects()) {
      if (proj.name.toLowerCase() === low && proj.repos.length) {
        return { name: proj.name, repoPath: proj.repos[0].path, project: proj.name };
      }
      for (const rp of proj.repos) {
        if (rp.name.toLowerCase() === low) {
          return { name: rp.name, repoPath: rp.path, project: proj.name };
        }
      }
    }
    throw new Error(`Unknown repo "${repo}". Registered repos: ${Array.from(this.repos.keys()).join(", ")}`);
  }

  listFolders({ repo = "", subpath = "", depth = 2 } = {}) {
    const rawTarget = String(repo || "").trim();
    const low = rawTarget.toLowerCase();
    // If asking for a multi-repo Antigravity project root (no subpath), show its repos + top-level dirs.
    if (rawTarget && !subpath) {
      const proj = this.listProjects().find((p) => p.name.toLowerCase() === low);
      if (proj && proj.repos.length > 1) {
        return {
          project: proj.name,
          repos: proj.repos.map((rp) => {
            try {
              const info = listRepoFolders(rp.path, { maxDepth: 1, maxEntries: 20 });
              return { name: rp.name, path: rp.path, entries: info.entries, truncated: info.truncated };
            } catch {
              return { name: rp.name, path: rp.path, entries: [], truncated: false };
            }
          }),
        };
      }
    }
    const { name, repoPath } = this._resolveRepo(rawTarget);
    const info = listRepoFolders(repoPath, { subpath, maxDepth: depth });
    return { repo: name, path: info.root, subpath: info.subpath, entries: info.entries, truncated: info.truncated };
  }

  searchThreads({ query = "", project = "", provider = "", limit = 15, includeArchived = false } = {}) {
    const q = String(query || "").trim();
    const proj = String(project || "").trim();
    const prov = String(provider || "").trim().toLowerCase();
    const maxRes = Math.max(1, Math.min(30, Number(limit) || 15));

    const bySession = new Map();
    for (const th of this._threads.values()) {
      if (th.session_id) bySession.set(`${th.provider}:${th.session_id}`, th);
    }

    if (this.discoverExternal) {
      const diskHits = searchDiskSessions({
        homeDir: this.homeDir,
        query: q,
        project: proj,
        provider: prov,
        limit: maxRes,
        excludeSessionKeys: this._archivedSessionKeys(),
        includeArchived: Boolean(includeArchived),
      });
      for (const item of diskHits) {
        this._upsertDiscoveredItem(item, bySession);
      }
    }

    const qTokens = q
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .split(/\s+/)
      .filter((t) => t.length >= 2);
    const projNorm = proj.toLowerCase().replace(/[^a-z0-9]+/g, "");

    const scored = [];
    for (const th of this._threads.values()) {
      if (!includeArchived && th.archived) continue;
      if (prov && th.provider !== prov) continue;
      if (projNorm) {
        const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
        const thProj = norm(th.project);
        const hay = thProj
          ? [thProj, ...(th.workspaces || []).map(norm)]
          : [th.repo || "", ...(th.workspaces || []), th.workdir || ""].map(norm);
        if (!hay.some((h) => h && (h === projNorm || h.includes(projNorm)))) {
          continue;
        }
      }
      let score = 1;
      if (qTokens.length) {
        const titleLow = th.title.toLowerCase();
        const metaLow = `${th.project || ""} ${th.repo || ""} ${(th.workspaces || []).join(" ")}`.toLowerCase();
        const snippetLow = (th.turns.length ? th.turns[th.turns.length - 1].text : "").toLowerCase();
        let hits = 0;
        score = 0;
        for (const tok of qTokens) {
          if (titleLow.includes(tok)) {
            hits += 1;
            score += 10;
          } else if (metaLow.includes(tok)) {
            hits += 1;
            score += 6;
          } else if (snippetLow.includes(tok)) {
            hits += 1;
            score += 3;
          }
        }
        if (hits === 0) continue;
        if (hits === qTokens.length) score += 8;
      }
      scored.push({ score, th });
    }

    scored.sort((a, b) => b.score - a.score || b.th.last_updated - a.th.last_updated);
    return scored.slice(0, maxRes).map(({ th }) => this._toSummary(th));
  }

  resolveThread(threadRef) {
    const ref = String(threadRef || "").trim();
    if (this._threads.has(ref)) return this._threads.get(ref);
    const low = ref.toLowerCase();
    const active = Array.from(this._threads.values()).filter((th) => !th.archived);
    const matches = active.filter(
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
    // Fallback: search disk sessions (finds older threads like Fiverr AOR outside the initial window).
    if (ref && this.discoverExternal) {
      const searched = this.searchThreads({ query: ref, limit: 5 });
      if (searched.length === 1 && this._threads.has(searched[0].thread_id)) {
        return this._threads.get(searched[0].thread_id);
      }
      if (searched.length > 1) {
        // Prefer exact substring title match if unique.
        const exact = searched.filter((s) => s.title.toLowerCase().includes(low));
        if (exact.length === 1 && this._threads.has(exact[0].thread_id)) {
          return this._threads.get(exact[0].thread_id);
        }
        const names = searched
          .slice(0, 4)
          .map((m) => `${m.title} (${m.thread_id})`)
          .join(", ");
        throw new Error(`Ambiguous thread "${threadRef}"; matches: ${names}`);
      }
    }
    throw new Error(`Thread not found: "${threadRef}"`);
  }

  listRepos() {
    return Array.from(this.repos.entries()).map(([name, repoPath]) => ({ name, path: repoPath }));
  }

  listThreads({ includeArchived = false } = {}) {
    if (this.discoverExternal) {
      this.syncLocalSessions({
        includeArchived: Boolean(includeArchived),
        ...(includeArchived ? { maxAgeHours: 720, limit: 60 } : {}),
      });
    }
    return Array.from(this._threads.values())
      .filter((t) => includeArchived || !t.archived)
      .sort((a, b) => b.last_updated - a.last_updated)
      .map((t) => this._toSummary(t));
  }

  getUsage() {
    const opts = {
      homeDir: this.homeDir,
      health: this.health,
      modelFallbacks: DEFAULT_MODEL_FALLBACKS,
      workerOrder: this.workerOrder,
    };
    if (this._execSyncFn) opts.execSyncFn = this._execSyncFn;
    return probeAllUsage(opts);
  }

  createThread({ title = "", repo = null, provider = null, model = null } = {}) {
    const { name: repoName, repoPath, project } = this._resolveRepo(repo);
    const chosenProvider = normalizeProvider(provider, this.workerOrder[0]);
    const tid = `th-${crypto.randomBytes(4).toString("hex")}`;
    const th = {
      thread_id: tid,
      title: String(title || "").trim() || `${repoName} thread`,
      project: project || "",
      workspaces: [path.basename(repoPath)],
      repo: repoName,
      workdir: repoPath,
      provider: chosenProvider,
      source:
        chosenProvider === "antigravity" && process.env.ANTIGRAVITY_LS_ADDRESS
          ? "app"
          : chosenProvider === "codex"
            ? "app"
            : "cli",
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
      sessionSource: th.source || "cli",
      project: th.project || "",
      title: th.title,
      health: this.health,
      homeDir: this.homeDir,
    };
    if (this._commandRunner) opts.runner = this._commandRunner;

    const result = await runTurnWithFailover(message, opts);
    th.provider = result.provider;
    if (result.model) th.model = result.model;
    if (result.session_id) {
      th.session_id = result.session_id;
      if (result.handed_off_from && th.source === "app") th.source = "cli";
    }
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
    const targetProvider = provider ? normalizeProvider(provider) : th.provider;
    if (
      targetProvider === "antigravity" &&
      th.source === "app" &&
      !process.env.ANTIGRAVITY_LS_ADDRESS &&
      !this._commandRunner
    ) {
      return {
        injected: false,
        thread_id: th.thread_id,
        title: th.title,
        provider: targetProvider,
        status: "blocked",
        error:
          "Cannot inject into an Antigravity App conversation while trelis-build runs outside Antigravity. Run `npx trelis-build install` on that computer to register trelis-build as an Antigravity sidecar, then retry.",
      };
    }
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
      provider: targetProvider,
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
    th.archivedLocally = true;
    th.last_updated = Date.now() / 1000;
    this._saveThreads();
    return { archived: true, thread_id: th.thread_id, title: th.title };
  }
}
