/**
 * Outbound WebSocket daemon connecting local coding agents to the Build with Voice relay.
 */

import WebSocket from "ws";

export class RunnerDaemon {
  constructor({
    serverUrl,
    token,
    machineName,
    machineId = "",
    manager,
    onPairCode = null,
    onRenameMachine = null,
    onLog = console.log,
  }) {
    this.serverUrl = serverUrl;
    this.token = token;
    this.machineName = machineName;
    this.machineId = machineId;
    this.manager = manager;
    this.onPairCode = onPairCode;
    this.onRenameMachine = onRenameMachine;
    this.onLog = onLog;
    this._ws = null;
    this._stopped = false;
    this._reconnectTimer = null;
    this._pingTimer = null;
    this._revTimer = null;
    this._connectedRevision = "";
  }

  async handleRpc(method, params = {}) {
    if (method === "repos.list") return this.manager.listRepos();
    if (method === "projects.list") return this.manager.listProjects();
    if (method === "folders.list") {
      return this.manager.listFolders({
        repo: String(params.repo || ""),
        subpath: String(params.subpath || ""),
        depth: Number(params.depth || 2),
      });
    }
    if (method === "threads.list") {
      return this.manager.listThreads({ includeArchived: Boolean(params.include_archived) });
    }
    if (method === "threads.search") {
      return this.manager.searchThreads({
        query: String(params.query || ""),
        project: String(params.project || ""),
        provider: String(params.provider || ""),
        limit: Number(params.limit || 15),
        includeArchived: Boolean(params.include_archived),
      });
    }
    if (method === "threads.create") {
      return this.manager.createThread({
        title: String(params.title || ""),
        repo: params.repo || null,
        provider: params.provider || null,
        model: params.model || null,
      });
    }
    if (method === "threads.send") {
      return this.manager.sendTurn(String(params.thread_id || ""), String(params.message || ""), {
        provider: params.provider || null,
        model: params.model || null,
        allowFallback: params.allow_fallback !== undefined ? Boolean(params.allow_fallback) : true,
      });
    }
    if (method === "threads.inject") {
      return this.manager.injectMessage(String(params.thread_id || ""), String(params.message || ""), {
        provider: params.provider || null,
        model: params.model || null,
        allowFallback: params.allow_fallback !== undefined ? Boolean(params.allow_fallback) : true,
      });
    }
    if (method === "threads.inspect") {
      return this.manager.inspectThread(String(params.thread_id || ""), {
        maxTurns: Number(params.max_turns || 12),
      });
    }
    if (method === "threads.set_provider") {
      return this.manager.setThreadProvider(String(params.thread_id || ""), String(params.provider || ""), {
        model: String(params.model || ""),
      });
    }
    if (method === "threads.rename") {
      return this.manager.renameThread(String(params.thread_id || ""), String(params.title || ""));
    }
    if (method === "threads.archive") {
      return this.manager.archiveThread(String(params.thread_id || ""));
    }
    if (method === "usage.get") return this.manager.getUsage();
    if (method === "machine.rename") {
      const cleaned = String(params.name || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 48);
      if (!cleaned) throw new Error("New machine name cannot be empty.");
      const oldName = this.machineName;
      this.machineName = cleaned;
      if (this.onRenameMachine) this.onRenameMachine(cleaned);
      return { old_name: oldName, machine: cleaned };
    }
    throw new Error(`Unknown runner RPC method: ${method}`);
  }

  requestNewPairCode() {
    if (this._ws && this._ws.readyState === WebSocket.OPEN) {
      this._ws.send(JSON.stringify({ type: "runner.new_pair_code" }));
      return true;
    }
    return false;
  }

  stop() {
    this._stopped = true;
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    if (this._pingTimer) clearInterval(this._pingTimer);
    if (this._revTimer) clearInterval(this._revTimer);
    if (this._ws) {
      try {
        this._ws.close();
      } catch {
        // ignore
      }
      this._ws = null;
    }
  }

  async runForever() {
    let backoffMs = 1000;
    while (!this._stopped) {
      try {
        await this._connectOnce(() => {
          backoffMs = 1000;
        });
      } catch (err) {
        if (this._stopped) break;
        const msg = err instanceof Error ? err.message : String(err);
        this.onLog(`Disconnected (${msg}); reconnecting in ${(backoffMs / 1000).toFixed(1)}s...`);
      }
      if (this._stopped) break;
      await new Promise((resolve) => {
        this._reconnectTimer = setTimeout(resolve, backoffMs);
      });
      backoffMs = Math.min(30000, backoffMs * 2);
    }
  }

  _connectOnce(onConnected) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.serverUrl, {
        headers: { Authorization: `Bearer ${this.token}` },
      });
      this._ws = ws;
      let settled = false;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        if (this._pingTimer) {
          clearInterval(this._pingTimer);
          this._pingTimer = null;
        }
        if (this._revTimer) {
          clearInterval(this._revTimer);
          this._revTimer = null;
        }
        this._connectedRevision = "";
        if (this._ws === ws) this._ws = null;
        fn(arg);
      };

      ws.on("open", () => {
        onConnected();
        this.manager.onEvent = async (payload) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "runner.event", ...payload }));
          }
        };
        ws.send(
          JSON.stringify({
            type: "runner.hello",
            machine: this.machineName,
            machine_id: this.machineId,
            repos: this.manager.listRepos(),
            projects: this.manager.listProjects(),
            worker_order: this.manager.workerOrder,
            usage: this.manager.getUsage(),
            threads: this.manager.listThreads().slice(0, 25),
          }),
        );
        this._pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.ping();
        }, 20000);
        const statusUrl = this._statusHttpUrl();
        if (statusUrl) {
          this._revTimer = setInterval(async () => {
            if (!this._connectedRevision || ws.readyState !== WebSocket.OPEN) return;
            try {
              const res = await fetch(statusUrl, { signal: AbortSignal.timeout(5000) });
              if (!res.ok) return;
              const data = await res.json();
              const liveRev = typeof data?.revision === "string" ? data.revision.trim() : "";
              if (liveRev && liveRev !== this._connectedRevision) {
                this.onLog(`Relay updated (${this._connectedRevision} -> ${liveRev}); reconnecting...`);
                ws.close(4000, "relay revision changed");
              }
            } catch {
              // ignore transient probe errors
            }
          }, 30000);
        }
      });

      ws.on("message", (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString("utf8"));
        } catch {
          return;
        }
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "relay.ack" && typeof msg.revision === "string" && msg.revision.trim()) {
          this._connectedRevision = msg.revision.trim();
        }
        if ((msg.type === "relay.ack" || msg.type === "runner.pair_code") && msg.pair_code) {
          if (this.onPairCode) this.onPairCode(msg.pair_code, msg.pair_url || "");
          return;
        }
        if (msg.type === "rpc.request") {
          const reqId = String(msg.id || "");
          const method = String(msg.method || "");
          const params = msg.params && typeof msg.params === "object" ? msg.params : {};
          this._dispatchAndReply(ws, reqId, method, params);
        }
      });

      ws.on("close", (code, reasonBuf) => {
        const reason = reasonBuf ? reasonBuf.toString("utf8") : "";
        done(resolve, { code, reason });
      });

      ws.on("error", (err) => {
        done(reject, err);
      });
    });
  }

  _statusHttpUrl() {
    try {
      const u = new URL(this.serverUrl);
      u.protocol = u.protocol === "wss:" ? "https:" : "http:";
      u.pathname = "/api/status";
      u.search = "";
      return u.toString();
    } catch {
      return "";
    }
  }

  async _dispatchAndReply(ws, reqId, method, params) {
    let payload;
    try {
      const result = await this.handleRpc(method, params);
      payload = { type: "rpc.response", id: reqId, ok: true, result };
    } catch (err) {
      payload = {
        type: "rpc.response",
        id: reqId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(payload));
      } catch {
        // ignore closed socket
      }
    }
  }
}
