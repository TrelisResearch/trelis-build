#!/usr/bin/env node
/**
 * trelis-build: Open-source local runner for Build with Voice (https://build.trelis.com).
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import qrcode from "qrcode-terminal";

import { RunnerDaemon } from "../src/daemon.mjs";
import { DEFAULT_WORKER_ORDER } from "../src/health.mjs";
import { discoverRepos } from "../src/repos.mjs";
import {
  backgroundServiceStatus,
  installBackgroundService,
  logFilePath,
  uninstallBackgroundService,
} from "../src/service.mjs";
import { ThreadManager } from "../src/threads.mjs";

const DEFAULT_RELAY_URL = process.env.BWV_RELAY_URL || "wss://build.trelis.com/ws/runner";
const PKG_VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

function configDir() {
  return path.join(os.homedir(), ".config", "trelis-build");
}

function cacheDir() {
  return path.join(os.homedir(), ".cache", "trelis-build");
}

function pidFilePath() {
  return path.join(cacheDir(), "runner.pid");
}

function pairFilePath() {
  return path.join(cacheDir(), "pair.json");
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readRunningPid() {
  try {
    const raw = fs.readFileSync(pidFilePath(), "utf8").trim();
    const pid = Number.parseInt(raw, 10);
    if (isPidAlive(pid)) return pid;
  } catch {
    // ignore
  }
  return null;
}

function stopDetachedRunner() {
  const pid = readRunningPid();
  if (!pid) return null;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // ignore
  }
  try {
    fs.unlinkSync(pidFilePath());
  } catch {
    // ignore
  }
  return pid;
}

function loadOrCreateToken(explicitToken) {
  if (explicitToken && explicitToken.trim()) return explicitToken.trim();
  const dir = configDir();
  const tokenFile = path.join(dir, "token");
  try {
    const existing = fs.readFileSync(tokenFile, "utf8").trim();
    if (existing) return existing;
  } catch {
    // create fresh token
  }
  const fresh = `bwv_${crypto.randomBytes(18).toString("hex")}`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(tokenFile, `${fresh}\n`, { encoding: "utf8", mode: 0o600 });
  return fresh;
}

function loadOrCreateMachineId() {
  const dir = configDir();
  const file = path.join(dir, "machine_id");
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (existing) return existing;
  } catch {
    // create fresh machine_id
  }
  const fresh = `m_${crypto.randomBytes(6).toString("hex")}`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, `${fresh}\n`, { encoding: "utf8", mode: 0o600 });
  return fresh;
}

function loadSavedMachineName() {
  const file = path.join(configDir(), "machine");
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (existing) return existing;
  } catch {
    // ignore
  }
  return "";
}

function saveMachineName(name) {
  const cleaned = String(name || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 48);
  if (!cleaned) return "";
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "machine"), `${cleaned}\n`, { encoding: "utf8", mode: 0o600 });
  return cleaned;
}

function parseArgs(argv) {
  const opts = {
    command: "start",
    server: DEFAULT_RELAY_URL,
    token: process.env.BWV_RUNNER_TOKEN || "",
    machine: "",
    machineExplicit: false,
    repos: [],
    workspaces: [],
    order: DEFAULT_WORKER_ORDER.join(","),
    projectId: "",
    noQr: false,
    foreground: false,
    asJson: false,
    help: false,
    version: false,
  };
  let i = 0;
  if (argv[0] && !argv[0].startsWith("-")) {
    if (["start", "stop", "usage", "threads", "install", "uninstall", "status", "logs"].includes(argv[0])) {
      opts.command = argv[0];
      i = 1;
    }
  }
  for (; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "-v" || a === "--version") opts.version = true;
    else if (a === "--no-qr") opts.noQr = true;
    else if (a === "-f" || a === "--foreground") opts.foreground = true;
    else if (a === "--json") opts.asJson = true;
    else if (a === "--server" && argv[i + 1]) opts.server = argv[++i];
    else if (a === "--token" && argv[i + 1]) opts.token = argv[++i];
    else if (a === "--machine" && argv[i + 1]) {
      opts.machine = argv[++i];
      opts.machineExplicit = true;
    }
    else if (a === "--repo" && argv[i + 1]) opts.repos.push(argv[++i]);
    else if (a === "--workspace" && argv[i + 1]) opts.workspaces.push(argv[++i]);
    else if (a === "--order" && argv[i + 1]) opts.order = argv[++i];
    else if (a === "--project-id" && argv[i + 1]) opts.projectId = argv[++i];
  }
  return opts;
}

function printHelp() {
  console.log(`trelis-build v${PKG_VERSION} - Local runner for Build with Voice (https://build.trelis.com)

Usage:
  npx trelis-build [options]           Start in background and print a pairing code + QR
  npx trelis-build stop                Stop the background runner
  npx trelis-build status              Check whether the runner is active
  npx trelis-build logs                Show recent background runner logs
  npx trelis-build install [options]   Also auto-start on login (macOS LaunchAgent / Linux systemd)
  npx trelis-build uninstall           Remove the login auto-start service
  npx trelis-build usage [--json]      Show local Antigravity, Claude, and Codex login status
  npx trelis-build threads [--json]    List discovered and active local threads

Options:
  -f, --foreground     Keep running in the foreground instead of detaching
  --repo <dir>         Expose a specific git repo (repeatable)
  --workspace <dir>    Auto-discover git repos inside a parent folder (repeatable)
  --machine <name>     Display name for this computer (default: hostname)
  --order <list>       Provider failover order (default: antigravity,claude,codex)
  --server <wss-url>   Relay URL (default: ${DEFAULT_RELAY_URL})
  --token <token>      Override saved runner token
  --no-qr              Hide terminal QR code
  -h, --help           Show this help
  -v, --version        Show version`);
}

function printPairingBlock(pairCode, pairUrl, { noQr = false, backgroundPid = null } = {}) {
  console.log("");
  if (!noQr && pairUrl) {
    qrcode.generate(pairUrl, { small: false }, (ascii) => {
      console.log(ascii);
    });
  }
  console.log(`Pairing code: ${pairCode}`);
  if (pairUrl) console.log(`Open on phone or desktop: ${pairUrl}`);
  console.log("Enter this code at https://build.trelis.com (or scan the QR code).");
  if (backgroundPid) {
    console.log(`Running in background (PID ${backgroundPid}). You can close this terminal.`);
    console.log("Stop anytime: npx trelis-build stop  |  Auto-start on login: npx trelis-build install\n");
  } else {
    console.log("Press 'p' for a fresh code, or Ctrl+C to stop.\n");
  }
}

function printStartupSummary(opts, repos, manager) {
  const usageSnaps = manager.getUsage();
  const threadCount = manager.listThreads().length;
  console.log("\nBuild with Voice: Runner Ready");
  console.log("Zero data retention. Trelis does not store audio or transcripts.");
  console.log(`Machine:  ${opts.machine}`);
  console.log(`Repos:    ${repos.map((r) => path.basename(r)).join(", ")}`);
  console.log(`Threads:  ${threadCount} discovered/active`);
  console.log("Providers:");
  for (const snap of usageSnaps) {
    const mark = snap.logged_in ? "OK" : "--";
    const plan = snap.plan ? ` (${snap.plan})` : "";
    console.log(`  [${mark}] ${snap.provider.padEnd(12)}${plan}  ${snap.quota_summary}`);
  }
}

function buildChildArgs(opts) {
  const args = [process.argv[1], "start", "--foreground", "--no-qr"];
  if (opts.server) args.push("--server", opts.server);
  if (opts.token) args.push("--token", opts.token);
  if (opts.machine) args.push("--machine", opts.machine);
  if (opts.order) args.push("--order", opts.order);
  for (const r of opts.repos) args.push("--repo", r);
  for (const w of opts.workspaces) args.push("--workspace", w);
  return args;
}

async function startDetachedAndWaitForPair(opts, repos, manager) {
  fs.mkdirSync(cacheDir(), { recursive: true });
  stopDetachedRunner();
  try {
    fs.unlinkSync(pairFilePath());
  } catch {
    // ignore
  }

  const lf = logFilePath();
  const logFd = fs.openSync(lf, "a");
  const child = spawn(process.execPath, buildChildArgs(opts), {
    cwd: process.cwd(),
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
  child.unref();
  fs.closeSync(logFd);

  if (!child.pid) {
    throw new Error("Failed to start background runner.");
  }
  fs.writeFileSync(pidFilePath(), `${child.pid}\n`, "utf8");
  printStartupSummary(opts, repos, manager);

  const deadline = Date.now() + 12000;
  let paired = null;
  while (Date.now() < deadline) {
    try {
      const raw = JSON.parse(fs.readFileSync(pairFilePath(), "utf8"));
      if (raw && raw.pid === child.pid && raw.pair_code) {
        paired = raw;
        break;
      }
    } catch {
      // still connecting
    }
    if (!isPidAlive(child.pid)) break;
    await new Promise((r) => setTimeout(r, 150));
  }

  if (paired) {
    printPairingBlock(paired.pair_code, paired.pair_url || "", {
      noQr: opts.noQr,
      backgroundPid: child.pid,
    });
    return;
  }

  if (!isPidAlive(child.pid)) {
    throw new Error(`Background runner exited unexpectedly. Check logs with: npx trelis-build logs (${lf})`);
  }
  console.log(`\nRunning in background (PID ${child.pid}), still connecting to relay...`);
  console.log(`Check logs: npx trelis-build logs  |  Stop: npx trelis-build stop\n`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.machine) {
    opts.machine = loadSavedMachineName() || os.hostname();
  }
  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.version) {
    console.log(PKG_VERSION);
    return;
  }

  if (opts.command === "stop") {
    const stoppedPid = stopDetachedRunner();
    const svc = backgroundServiceStatus();
    if (stoppedPid) {
      console.log(`Stopped background runner (PID ${stoppedPid}).`);
    } else if (!svc.running) {
      console.log("No background runner is currently running.");
    }
    if (svc.installed || svc.running) {
      console.log("Note: login auto-start service is installed. Run `npx trelis-build uninstall` to stop it too.");
    }
    return;
  }

  if (opts.command === "install") {
    loadOrCreateToken(opts.token);
    stopDetachedRunner();
    const info = installBackgroundService({
      cwd: process.cwd(),
      repos: opts.repos,
      workspaces: opts.workspaces,
      machine: opts.machineExplicit ? opts.machine : "",
      server: opts.server === DEFAULT_RELAY_URL ? "" : opts.server,
      order: opts.order === DEFAULT_WORKER_ORDER.join(",") ? "" : opts.order,
      projectId: opts.projectId,
    });
    console.log(`Installed background runner (${info.platform}).`);
    console.log(`Service: ${info.serviceFile}`);
    if (info.projectId) console.log(`Project: ${info.projectId}`);
    console.log(`Logs:    ${info.logFile}`);
    console.log("You can close this terminal now. Run `npx trelis-build status` or `npx trelis-build uninstall` anytime.");
    return;
  }

  if (opts.command === "uninstall") {
    const info = uninstallBackgroundService();
    console.log(`Stopped and removed login background runner (${info.serviceFile}).`);
    return;
  }

  if (opts.command === "status") {
    const detachedPid = readRunningPid();
    const st = backgroundServiceStatus();
    console.log(`Background PID: ${detachedPid ? `running (PID ${detachedPid})` : "not running"}`);
    console.log(`Login service:  ${st.running ? "running" : st.installed ? "installed (stopped)" : "not installed"}`);
    console.log(`Logs:           ${st.logFile}`);
    return;
  }

  if (opts.command === "logs") {
    const lf = logFilePath();
    if (!fs.existsSync(lf)) {
      console.log(`No log file yet at ${lf}.`);
      return;
    }
    const lines = fs.readFileSync(lf, "utf8").split(/\r?\n/).slice(-60).join("\n");
    console.log(lines);
    return;
  }

  const repos = discoverRepos(opts.repos, opts.workspaces);
  const workerOrder = opts.order
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const manager = new ThreadManager(repos, { workerOrder });

  if (opts.command === "usage") {
    const snaps = manager.getUsage();
    if (opts.asJson) {
      console.log(JSON.stringify(snaps, null, 2));
    } else {
      for (const s of snaps) {
        const login = s.logged_in ? "logged-in" : "signed-out";
        const plan = s.plan ? ` (${s.plan})` : "";
        console.log(`${s.provider.padEnd(12)} ${login.padEnd(10)}${plan} health=${s.health} ${s.quota_summary}`);
      }
    }
    return;
  }

  if (opts.command === "threads") {
    const rows = manager.listThreads();
    if (opts.asJson) {
      console.log(JSON.stringify(rows, null, 2));
    } else {
      for (const r of rows) {
        console.log(`${r.thread_id} [${r.provider}:${r.status}] ${r.title} (${r.repo})`);
      }
    }
    return;
  }

  const token = loadOrCreateToken(opts.token);
  const machineId = loadOrCreateMachineId();

  if (!opts.foreground) {
    const svc = backgroundServiceStatus();
    if (svc.running) {
      console.log(`Login background service is already running (${svc.platform}: ${svc.serviceFile}).`);
      console.log("Not starting a duplicate runner. Use `npx trelis-build status` or `npx trelis-build uninstall` first.");
      return;
    }
    await startDetachedAndWaitForPair(opts, repos, manager);
    return;
  }

  printStartupSummary(opts, repos, manager);

  let printedOnce = false;
  const daemon = new RunnerDaemon({
    serverUrl: opts.server,
    token,
    machineName: opts.machine,
    machineId,
    manager,
    onRenameMachine: (newName) => saveMachineName(newName),
    onPairCode: (code, pairUrl) => {
      try {
        fs.mkdirSync(cacheDir(), { recursive: true });
        fs.writeFileSync(
          pairFilePath(),
          JSON.stringify({ pid: process.pid, pair_code: code, pair_url: pairUrl, ts: Date.now() }),
          "utf8",
        );
      } catch {
        // ignore
      }
      if (!printedOnce) {
        printedOnce = true;
        console.log("\nConnected to Build with Voice.");
      }
      printPairingBlock(code, pairUrl, { noQr: opts.noQr });
    },
  });

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (key) => {
      if (key === "\u0003") {
        daemon.stop();
        process.exit(0);
      }
      if (key === "p" || key === "P") {
        daemon.requestNewPairCode();
      }
    });
  }

  const shutdown = () => {
    daemon.stop();
    try {
      if (readRunningPid() === process.pid) fs.unlinkSync(pidFilePath());
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await daemon.runForever();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
