import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { RunnerDaemon } from "../src/daemon.mjs";
import { ProviderHealth, modelSteps, probeAllUsage } from "../src/health.mjs";
import { discoverRepos, listRepoFolders } from "../src/repos.mjs";
import {
  antigravitySidecarStatus,
  installAntigravitySidecar,
  renderLinuxUnit,
  renderMacPlist,
  uninstallAntigravitySidecar,
} from "../src/service.mjs";
import {
  SUBSCRIPTION_STRIPPED_ENV_VARS,
  buildProviderCommand,
  buildSubscriptionEnv,
  extractReplyText,
  resolveProviderBinary,
  runCodexAppServerTurn,
  runTurnWithFailover,
} from "../src/providers.mjs";
import { ThreadManager } from "../src/threads.mjs";
import { cleanTurnText, discoverRecentSessions } from "../src/transcripts.mjs";

function makeTempDir(prefix = "trelis-build-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("subscription billing firewall strips all 4 pay-as-you-go API keys", () => {
  const baseEnv = {
    PATH: "/usr/bin",
    OPENAI_API_KEY: "sk-openai",
    ANTHROPIC_API_KEY: "sk-ant",
    GEMINI_API_KEY: "AIza-gem",
    GOOGLE_API_KEY: "AIza-goog",
    KEEP_ME: "yes",
  };
  const env = buildSubscriptionEnv("claude", { baseEnv });
  for (const k of SUBSCRIPTION_STRIPPED_ENV_VARS) {
    assert.equal(k in env, false, `${k} should be stripped`);
  }
  assert.equal(env.KEEP_ME, "yes");
  assert.equal(env.BWV_AGENT_PROVIDER, "claude");
});

test("two-tier model and cross-provider failover with transcript handoff", async () => {
  const tmp = makeTempDir();
  const health = new ProviderHealth(path.join(tmp, "health.json"));
  const calls = [];
  const fakeRunner = async (exe, args) => {
    calls.push([path.basename(exe), args]);
    if (calls.length === 1) {
      return { exitCode: 1, stdout: "", stderr: "rate limit 429" };
    }
    if (calls.length === 2) {
      return { exitCode: 1, stdout: "", stderr: "quota_exhausted" };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({ type: "result", session_id: "sess-claude-1", result: "Fixed on Claude." }),
      stderr: "",
    };
  };

  const res = await runTurnWithFailover("fix the bug", {
    workdir: tmp,
    preferredProvider: "antigravity",
    workerOrder: ["antigravity", "claude", "codex"],
    health,
    homeDir: tmp,
    runner: fakeRunner,
  });

  assert.equal(res.ok, true);
  assert.equal(res.provider, "claude");
  assert.equal(res.session_id, "sess-claude-1");
  assert.equal(res.reply_text, "Fixed on Claude.");
  assert.equal(res.attempts.length, 3);
  assert.equal(health.stateLabel("antigravity"), "cooling_down");
  assert.equal(health.stateLabel("antigravity/claude-opus-5-5-high"), "cooling_down");
  assert.equal(health.stateLabel("claude"), "ok");
});

test("modelSteps assigns distinct health keys for intra-provider fallbacks", () => {
  const steps = modelSteps(
    ["antigravity", "claude"],
    { antigravity: "gemini-4-neon-high", claude: "claude-fable-5-2" },
    { antigravity: ["claude-opus-5-5-high"], claude: ["claude-opus-5-5"] },
  );
  assert.deepEqual(
    steps.map((s) => s.healthKey),
    ["antigravity", "antigravity/claude-opus-5-5-high", "claude", "claude/claude-opus-5-5"],
  );
});

test("transcript cleaning strips Claude XML noise and discovers recent sessions", () => {
  assert.equal(
    cleanTurnText("<system-reminder>secret noise</system-reminder>Real user question"),
    "Real user question",
  );

  const home = makeTempDir();
  const projDir = path.join(home, ".claude", "projects", "-Users-dev-myrepo");
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(
    path.join(projDir, "abc12345.jsonl"),
    [
      JSON.stringify({ type: "user", cwd: "/Users/dev/myrepo", message: { role: "user", content: "Ship the CLI" } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: "Done." } }),
    ].join("\n"),
    "utf8",
  );
  // Subagent file must be ignored
  fs.writeFileSync(
    path.join(projDir, "agent-sub1.jsonl"),
    JSON.stringify({ type: "user", message: { role: "user", content: "subagent" } }),
    "utf8",
  );

  const found = discoverRecentSessions({ homeDir: home });
  assert.equal(found.length, 1);
  assert.equal(found[0].provider, "claude");
  assert.equal(found[0].sessionId, "abc12345");
  assert.equal(found[0].repo, "myrepo");
  assert.equal(found[0].title, "Ship the CLI");
});

test("ThreadManager creates, renames, inspects, and archives threads", () => {
  const tmp = makeTempDir();
  const repoDir = path.join(tmp, "demo-repo");
  fs.mkdirSync(repoDir);
  const mgr = new ThreadManager([repoDir], { stateDir: path.join(tmp, "state"), homeDir: tmp, discoverExternal: false });

  const th = mgr.createThread({ title: "Initial title", repo: "demo-repo", provider: "codex" });
  assert.equal(th.repo, "demo-repo");
  assert.equal(th.provider, "codex");

  const renamed = mgr.renameThread(th.thread_id, "Renamed title");
  assert.equal(renamed.title, "Renamed title");
  assert.equal(mgr.listThreads().length, 1);

  mgr.archiveThread(th.thread_id);
  assert.equal(mgr.listThreads().length, 0);
});

test("probeAllUsage reports safe snapshots without returning secret tokens", () => {
  const home = makeTempDir();
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".codex", "auth.json"),
    JSON.stringify({ tokens: { access_token: "secret-access-token" } }),
    "utf8",
  );
  const snaps = probeAllUsage({ homeDir: home, execSyncFn: () => ({ status: 1, stdout: "", stderr: "" }) });
  assert.equal(snaps.length, 3);
  assert.equal(JSON.stringify(snaps).includes("secret-access-token"), false);
  const codex = snaps.find((s) => s.provider === "codex");
  assert.equal(codex.logged_in, true);
  assert.equal(codex.connect_command, "codex login");
  assert.equal(codex.failover_rank, 3);
});

test("discoverRepos finds 1-level and 2-level nested git repos while skipping hidden and OS dirs", () => {
  const root = makeTempDir();
  fs.mkdirSync(path.join(root, "top-repo", ".git"), { recursive: true });
  fs.mkdirSync(path.join(root, "work", "dialt", ".git"), { recursive: true });
  fs.mkdirSync(path.join(root, "Library", "ignored-repo", ".git"), { recursive: true });
  fs.mkdirSync(path.join(root, ".hidden", "secret-repo", ".git"), { recursive: true });

  const found = discoverRepos([], [], { cwd: root });
  const names = found.map((p) => path.basename(p));
  assert.deepEqual(names, ["top-repo", "dialt"]);
});

test("background service templates render valid launchd plist and systemd unit", () => {
  const plist = renderMacPlist({
    cmdArgs: ["/usr/local/bin/npx", "--yes", "trelis-build", "--no-qr"],
    cwd: "/Users/dev/code",
    logFile: "/Users/dev/.cache/trelis-build/runner.log",
    envPath: "/usr/local/bin:/usr/bin",
  });
  assert.equal(plist.includes("<string>com.trelis.build</string>"), true);
  assert.equal(plist.includes("<key>KeepAlive</key>"), true);

  const unit = renderLinuxUnit({
    cmdArgs: ["/usr/bin/npx", "--yes", "trelis-build", "--no-qr"],
    cwd: "/home/dev/code",
    logFile: "/home/dev/.cache/trelis-build/runner.log",
    envPath: "/usr/bin:/bin",
  });
  assert.equal(unit.includes("Restart=always"), true);
  assert.equal(unit.includes("ExecStart=/usr/bin/npx --yes trelis-build --no-qr"), true);
});

test("discoverRecentSessions prefers native Claude custom-title and Codex session_index titles over first message", () => {
  const home = makeTempDir();
  // Claude with custom-title event
  const claudeDir = path.join(home, ".claude", "projects", "-Users-dev-dialt");
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, "sess-claude-99.jsonl"),
    [
      JSON.stringify({ type: "user", cwd: "/Users/dev/dialt", message: { role: "user", content: "Okay, 2 things..." } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: "Working on it." } }),
      JSON.stringify({ type: "custom-title", customTitle: "Ship streaming TTS video PR" }),
    ].join("\n"),
    "utf8",
  );

  // Codex with session_index.jsonl title
  const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "21");
  fs.mkdirSync(codexDir, { recursive: true });
  const codexId = "01a29066-d08d-7b02-930c-90c003587ad4";
  fs.writeFileSync(
    path.join(codexDir, `rollout-2026-12-21-${codexId}.jsonl`),
    JSON.stringify({ type: "item.completed", cwd: "/Users/dev/api", item: { type: "user_message", text: "hi" } }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(home, ".codex", "session_index.jsonl"),
    JSON.stringify({ id: codexId, thread_name: "Fix billing auto-top-up webhook" }) + "\n",
    "utf8",
  );

  const found = discoverRecentSessions({ homeDir: home });
  const claude = found.find((s) => s.provider === "claude");
  const codex = found.find((s) => s.provider === "codex");
  assert.equal(claude.title, "Ship streaming TTS video PR");
  assert.equal(claude.hasNativeTitle, true);
  assert.equal(codex.title, "Fix billing auto-top-up webhook");
  assert.equal(codex.hasNativeTitle, true);
});

test("buildProviderCommand uses agy -p --output-format json --conversation and --project", () => {
  const [exe, args] = buildProviderCommand("antigravity", "run tests", {
    executable: "/opt/homebrew/bin/agy",
    sessionId: "conv-123",
    model: "gemini-4-neon-high",
  });
  assert.equal(exe, "/opt/homebrew/bin/agy");
  assert.deepEqual(args, ["-p", "--output-format", "json", "--model", "gemini-4-neon-high", "--conversation", "conv-123", "run tests"]);

  const [, newArgs] = buildProviderCommand("antigravity", "start", {
    executable: "/opt/homebrew/bin/agy",
    project: "trelis-dialt",
    model: "gemini-4-neon-high",
  });
  assert.deepEqual(newArgs, ["-p", "--output-format", "json", "--model", "gemini-4-neon-high", "--project", "trelis-dialt", "start"]);
});

test("Claude tool_result blocks are excluded from parsed user turns", () => {
  const home = makeTempDir();
  const claudeDir = path.join(home, ".claude", "projects", "-Users-dev-dialt");
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, "tool-noise-1.jsonl"),
    [
      JSON.stringify({
        type: "user",
        cwd: "/Users/dev/dialt",
        message: { role: "user", content: [{ type: "text", text: "Check the PR status" }] },
      }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", content: "jq - commandline JSON processor" }] },
      }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "PR is green." }] },
      }),
    ].join("\n"),
    "utf8",
  );
  const found = discoverRecentSessions({ homeDir: home });
  assert.equal(found.length, 1);
  assert.equal(found[0].turns.length, 2);
  assert.equal(found[0].turns.some((t) => t.text.includes("commandline JSON processor")), false);
});

test("Antigravity projects, archived annotations, dual App/CLI discovery, and disk search work end-to-end", () => {
  const home = makeTempDir();
  const projDir = path.join(home, ".gemini", "config", "projects");
  fs.mkdirSync(projDir, { recursive: true });
  const repoA = path.join(home, "soc2-evidence");
  const repoB = path.join(home, "dialt");
  fs.mkdirSync(path.join(repoA, "docs"), { recursive: true });
  fs.mkdirSync(path.join(repoB, "training"), { recursive: true });
  fs.writeFileSync(
    path.join(projDir, "proj-1.json"),
    JSON.stringify({
      id: "proj-1",
      name: "trelis-dialt",
      projectResources: {
        resources: [
          { gitFolder: { folderUri: `file://${repoA}` } },
          { gitFolder: { folderUri: `file://${repoB}` } },
        ],
      },
    }),
    "utf8",
  );

  // Create an Antigravity CLI brain transcript too
  const cliLogDir = path.join(home, ".gemini", "antigravity-cli", "brain", "cli-conv-1", ".system_generated", "logs");
  fs.mkdirSync(cliLogDir, { recursive: true });
  fs.writeFileSync(
    path.join(cliLogDir, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", content: "Run CLI check" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "CLI check passed." }),
    ].join("\n"),
    "utf8",
  );

  // Create an archived App brain transcript that must be skipped
  const appLogDir = path.join(home, ".gemini", "antigravity", "brain", "app-arch-1", ".system_generated", "logs");
  const annDir = path.join(home, ".gemini", "antigravity", "annotations");
  fs.mkdirSync(appLogDir, { recursive: true });
  fs.mkdirSync(annDir, { recursive: true });
  fs.writeFileSync(
    path.join(appLogDir, "transcript.jsonl"),
    JSON.stringify({ type: "USER_INPUT", content: "Old archived chat" }) + "\n",
    "utf8",
  );
  fs.writeFileSync(path.join(annDir, "app-arch-1.pbtxt"), 'title:"Archived" archived:true\n', "utf8");

  const mgr = new ThreadManager([repoB], { stateDir: path.join(home, "state"), homeDir: home, discoverExternal: true });
  const projects = mgr.listProjects();
  assert.equal(projects.length, 1);
  assert.equal(projects[0].name, "trelis-dialt");

  const threads = mgr.listThreads();
  assert.equal(threads.length, 1);
  assert.equal(threads[0].provider, "antigravity");
  assert.equal(threads[0].source, "cli");

  const projFolders = mgr.listFolders({ repo: "trelis-dialt" });
  assert.equal(projFolders.project, "trelis-dialt");
  assert.equal(projFolders.repos.length, 2);

  const repoFolders = listRepoFolders(repoB);
  assert.equal(repoFolders.entries.some((e) => e.name === "training" && e.type === "dir"), true);
  assert.throws(() => listRepoFolders(repoB, { subpath: "../soc2-evidence" }), /escapes/);
});

test("RunnerDaemon handles machine.rename RPC and invokes persistence callback", async () => {
  const saved = [];
  const daemon = new RunnerDaemon({
    serverUrl: "wss://example.com/ws/runner",
    token: "tok",
    machineName: "box-node-123",
    manager: {},
    onRenameMachine: (name) => saved.push(name),
  });
  const res = await daemon.handleRpc("machine.rename", { name: "Boat Box" });
  assert.deepEqual(res, { old_name: "box-node-123", machine: "Boat Box" });
  assert.equal(daemon.machineName, "Boat Box");
  assert.deepEqual(saved, ["Boat Box"]);
});

test("Antigravity App sidecar resolves agentapi, sends --as-user, and manages sidecar config", () => {
  const home = makeTempDir("ag-sidecar-");
  const agBin = path.join(home, ".gemini", "antigravity", "bin");
  fs.mkdirSync(agBin, { recursive: true });
  const agentApi = path.join(agBin, "agentapi");
  fs.writeFileSync(agentApi, "#!/bin/sh\n", { mode: 0o755 });

  assert.equal(
    resolveProviderBinary("antigravity", {
      homeDir: home,
      env: { PATH: "/usr/bin", ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:41234" },
    }),
    agentApi,
  );
  const [exe, args] = buildProviderCommand("antigravity", "Check build", {
    executable: agentApi,
    sessionId: "conv-123",
    model: "gemini-4-neon-high",
  });
  assert.equal(exe, agentApi);
  assert.deepEqual(args, ["send-message", "--as-user", "--model=gemini-4-neon-high", "--", "conv-123", "Check build"]);

  const [lsExe, lsArgs] = buildProviderCommand("antigravity", "Check build", {
    executable: "/opt/bin/language_server",
    sessionId: "conv-123",
    model: "gemini-4-neon-high",
  });
  assert.equal(lsExe, "/opt/bin/language_server");
  assert.deepEqual(lsArgs, [
    "agentapi",
    "send-message",
    "--as-user",
    "--model=gemini-4-neon-high",
    "--",
    "conv-123",
    "Check build",
  ]);

  const cfgDir = path.join(home, ".gemini", "config");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(
    path.join(cfgDir, "config.json"),
    JSON.stringify({ sidecars: { "factory-slack-poller": { enabled: true, projectId: "proj-abc", schemaVersion: 1 } } }),
    "utf8",
  );
  const installed = installAntigravitySidecar({ homeDir: home, cwd: home });
  assert.equal(installed.platform, "antigravity-sidecar");
  assert.equal(installed.projectId, "proj-abc");
  assert.equal(antigravitySidecarStatus({ homeDir: home }).enabled, true);

  uninstallAntigravitySidecar({ homeDir: home });
  assert.equal(antigravitySidecarStatus({ homeDir: home }).enabled, false);
});

test("Antigravity App thread outside sidecar fails with actionable install guidance", async () => {
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  try {
    const res = await runTurnWithFailover("Hello", {
      workdir: os.tmpdir(),
      preferredProvider: "antigravity",
      sessionId: "app-conv-1",
      sessionProvider: "antigravity",
      sessionSource: "app",
      allowFallback: false,
    });
    assert.equal(res.ok, false);
    assert.match(res.error || "", /sidecar/i);
  } finally {
    if (prevAddr !== undefined) process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
  }
});

test("listThreads and searchThreads hide archived chats by default and expose them with includeArchived", () => {
  const home = makeTempDir("arch-home-");
  const repo = makeTempDir("arch-repo-");
  const activeId = "11111111-1111-1111-1111-111111111111";
  const archId = "22222222-2222-2222-2222-222222222222";
  for (const [sid, title, archived] of [
    [activeId, "Active Voice Chat", false],
    [archId, "Archived Legacy Chat", true],
  ]) {
    const logDir = path.join(home, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, "transcript.jsonl"),
      JSON.stringify({ role: "user", content: title }) + "\n",
      "utf8",
    );
    if (archived) {
      const annDir = path.join(home, ".gemini", "antigravity", "annotations");
      fs.mkdirSync(annDir, { recursive: true });
      fs.writeFileSync(path.join(annDir, `${sid}.pbtxt`), "archived: true\n", "utf8");
    }
  }

  const mgr = new ThreadManager([repo], { homeDir: home, stateDir: makeTempDir("arch-state-") });
  const defaultList = mgr.listThreads();
  assert.equal(defaultList.length, 1);
  assert.equal(defaultList[0].session_id, activeId);
  assert.equal(defaultList[0].archived, false);

  const withArch = mgr.listThreads({ includeArchived: true });
  assert.equal(withArch.length, 2);
  assert.equal(withArch.find((t) => t.session_id === archId)?.archived, true);

  // Locally archiving the active thread hides it from default list/search, but includeArchived still returns it.
  mgr.archiveThread(defaultList[0].thread_id);
  assert.equal(mgr.listThreads().length, 0);
  assert.equal(mgr.searchThreads({ query: "Active", includeArchived: false }).length, 0);
  assert.equal(mgr.searchThreads({ query: "Active", includeArchived: true }).length, 1);
});

test("injectMessage immediately reports blocked when targeting Antigravity App outside sidecar", async () => {
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  try {
    const home = makeTempDir("inj-home-");
    const repo = makeTempDir("inj-repo-");
    const sid = "33333333-3333-3333-3333-333333333333";
    const logDir = path.join(home, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, "transcript.jsonl"), JSON.stringify({ role: "user", content: "App chat" }) + "\n");
    const mgr = new ThreadManager([repo], { homeDir: home, stateDir: makeTempDir("inj-state-") });
    const list = mgr.listThreads();
    const res = await mgr.injectMessage(list[0].thread_id, "Hello");
    assert.equal(res.injected, false);
    assert.equal(res.status, "blocked");
    assert.match(res.error || "", /sidecar/i);
  } finally {
    if (prevAddr !== undefined) process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
  }
});

test("extractReplyText converts agentapi sendMessage ACK JSON into clean confirmation", () => {
  const ack = JSON.stringify({
    response: { sendMessage: { recipientId: "e0a2f8a0-058a-4118-a55e-4165e67855ed", content: "Check status" } },
  });
  assert.equal(extractReplyText("antigravity", ack), "Sent: Check status");
  const emptyAck = JSON.stringify({ response: { sendMessage: { recipientId: "e0a2f8a0" } } });
  assert.equal(extractReplyText("antigravity", emptyAck), "Sent to Antigravity App.");
});

test("ThreadManager clears stale persisted error status on reload", () => {
  const stateDir = makeTempDir("stale-err-state-");
  const repo = makeTempDir("stale-err-repo-");
  fs.writeFileSync(
    path.join(stateDir, "threads.json"),
    JSON.stringify([
      {
        thread_id: "th-1",
        title: "Old Error Thread",
        repo: path.basename(repo),
        workdir: repo,
        provider: "antigravity",
        status: "error",
        last_error: "Previous transient failure",
        last_updated: 1000,
        turns: [],
      },
    ]),
  );
  const mgr = new ThreadManager([repo], { stateDir, discoverExternal: false });
  const list = mgr.listThreads();
  assert.equal(list[0].status, "idle");
});

test("discoverRecentSessions skips ephemeral .cache and /tmp workdir sessions", () => {
  const home = makeTempDir("ephem-home-");
  const goodSid = "44444444-4444-4444-4444-444444444444";
  const cacheSid = "55555555-5555-5555-5555-555555555555";
  const tmpSid = "66666666-6666-6666-6666-666666666666";

  const goodDir = path.join(home, ".claude", "projects", "-home-user-dialt");
  const cacheDir = path.join(home, ".claude", "projects", "-home-user--cache-factory-os-wt-1");
  const tmpDir = path.join(home, ".claude", "projects", "-tmp-scratch-run");
  for (const [dir, sid, cwd] of [
    [goodDir, goodSid, "/home/user/dialt"],
    [cacheDir, cacheSid, "/home/user/.cache/factory-os/wt-1"],
    [tmpDir, tmpSid, "/tmp/scratch-run"],
  ]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${sid}.jsonl`),
      JSON.stringify({ role: "user", cwd, content: `Session in ${cwd}` }) + "\n",
      "utf8",
    );
  }

  const found = discoverRecentSessions({ homeDir: home, maxAgeHours: 72, limit: 20 });
  assert.deepEqual(
    found.map((f) => f.sessionId),
    [goodSid],
  );
});

test("runCodexAppServerTurn drives Codex app-server JSON-RPC for visible sessions and handles resume fallback", async () => {
  const sentMessages = [];
  const fakeSpawn = (exe, args) => {
    assert.equal(exe, "codex");
    assert.deepEqual(args, ["app-server", "--stdio"]);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.stdin.on("finish", () => {
      child.exitCode = 0;
      queueMicrotask(() => child.emit("close", 0));
    });
    child.kill = () => {
      child.exitCode = 0;
      queueMicrotask(() => child.emit("close", 0));
    };
    let inBuf = "";
    child.stdin.on("data", (chunk) => {
      inBuf += chunk.toString("utf8");
      let nl = inBuf.indexOf("\n");
      while (nl !== -1) {
        const msg = JSON.parse(inBuf.slice(0, nl));
        inBuf = inBuf.slice(nl + 1);
        sentMessages.push(msg);
        if (msg.method === "initialize") {
          child.stdout.write(`${JSON.stringify({ id: msg.id, result: { userAgent: "trelis-build" } })}\n`);
        } else if (msg.method === "thread/start") {
          child.stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: "01a2-visible-1" } } })}\n`);
        } else if (msg.method === "turn/start") {
          child.stdout.write(`${JSON.stringify({ id: msg.id, result: { turn: { id: "turn-1" } } })}\n`);
          // Send a server-initiated interactive request to verify we reject it cleanly instead of hanging.
          child.stdout.write(`${JSON.stringify({ id: 99, method: "item/commandExecution/requestApproval", params: {} })}\n`);
          child.stdout.write(
            `${JSON.stringify({
              method: "item/completed",
              params: {
                threadId: "01a2-visible-1",
                turnId: "turn-1",
                item: { type: "agentMessage", phase: "final", text: "Visible Codex reply." },
              },
            })}\n`,
          );
          child.stdout.write(
            `${JSON.stringify({
              method: "turn/completed",
              params: { threadId: "01a2-visible-1", turn: { id: "turn-1", status: "completed" } },
            })}\n`,
          );
        }
        nl = inBuf.indexOf("\n");
      }
    });
    return child;
  };

  const res = await runCodexAppServerTurn("codex", "Say hello", {
    cwd: "/tmp/demo",
    env: {},
    title: "Voice Codex Chat",
    model: "gpt-6.3-astra",
    spawnFn: fakeSpawn,
  });
  assert.equal(res.exitCode, 0);
  assert.equal(res.fallbackToExec, false);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.session_id, "01a2-visible-1");
  assert.equal(parsed.result, "Visible Codex reply.");
  assert.equal(sentMessages.some((m) => m.method === "thread/start" && m.params.ephemeral === false), true);
  assert.equal(
    sentMessages.some((m) => m.method === "thread/name/set" && m.params.name === "Voice Codex Chat"),
    true,
  );
  assert.equal(sentMessages.some((m) => m.id === 99 && m.error?.code === -32601), true);

  // Resume failure on legacy hidden exec session flags fallbackToExec=true cleanly.
  const failResumeSpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => {
      child.exitCode = 1;
      queueMicrotask(() => child.emit("close", 1));
    };
    let inBuf = "";
    child.stdin.on("data", (chunk) => {
      inBuf += chunk.toString("utf8");
      let nl = inBuf.indexOf("\n");
      while (nl !== -1) {
        const msg = JSON.parse(inBuf.slice(0, nl));
        inBuf = inBuf.slice(nl + 1);
        if (msg.method === "initialize") {
          child.stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
        } else if (msg.method === "thread/resume") {
          child.stdout.write(`${JSON.stringify({ id: msg.id, error: { code: -32000, message: "Thread not found" } })}\n`);
        }
        nl = inBuf.indexOf("\n");
      }
    });
    return child;
  };
  const fb = await runCodexAppServerTurn("codex", "Continue", {
    cwd: "/tmp/demo",
    env: {},
    sessionId: "legacy-exec-id",
    spawnFn: failResumeSpawn,
  });
  assert.equal(fb.exitCode, 1);
  assert.equal(fb.fallbackToExec, true);
});
