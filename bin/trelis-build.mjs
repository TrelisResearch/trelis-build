#!/usr/bin/env node
/**
 * trelis-build: Open-source local runner for Build with Voice (https://build.trelis.com).
 */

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
const PKG_VERSION = "0.1.2";

function configDir() {
  return path.join(os.homedir(), ".config", "trelis-build");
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

function parseArgs(argv) {
  const opts = {
    command: "start",
    server: DEFAULT_RELAY_URL,
    token: process.env.BWV_RUNNER_TOKEN || "",
    machine: os.hostname(),
    repos: [],
    workspaces: [],
    order: DEFAULT_WORKER_ORDER.join(","),
    noQr: false,
    asJson: false,
    help: false,
    version: false,
  };
  let i = 0;
  if (argv[0] && !argv[0].startsWith("-")) {
    if (["start", "usage", "threads", "install", "uninstall", "status", "logs"].includes(argv[0])) {
      opts.command = argv[0];
      i = 1;
    }
  }
  for (; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "-v" || a === "--version") opts.version = true;
    else if (a === "--no-qr") opts.noQr = true;
    else if (a === "--json") opts.asJson = true;
    else if (a === "--server" && argv[i + 1]) opts.server = argv[++i];
    else if (a === "--token" && argv[i + 1]) opts.token = argv[++i];
    else if (a === "--machine" && argv[i + 1]) opts.machine = argv[++i];
    else if (a === "--repo" && argv[i + 1]) opts.repos.push(argv[++i]);
    else if (a === "--workspace" && argv[i + 1]) opts.workspaces.push(argv[++i]);
    else if (a === "--order" && argv[i + 1]) opts.order = argv[++i];
  }
  return opts;
}

function printHelp() {
  console.log(`trelis-build v${PKG_VERSION} - Local runner for Build with Voice (https://build.trelis.com)

Usage:
  npx trelis-build [options]           Run in foreground and print a pairing code + QR
  npx trelis-build install [options]   Run in the background automatically on login (macOS/Linux)
  npx trelis-build status              Check whether the background runner is active
  npx trelis-build logs                Show recent background runner logs
  npx trelis-build uninstall           Stop and remove the background runner
  npx trelis-build usage [--json]      Show local Antigravity, Claude, and Codex login status
  npx trelis-build threads [--json]    List discovered and active local threads

Options:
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

function printPairingBlock(pairCode, pairUrl, { noQr = false } = {}) {
  console.log("");
  if (!noQr && pairUrl) {
    qrcode.generate(pairUrl, { small: false }, (ascii) => {
      console.log(ascii);
    });
  }
  console.log(`Pairing code: ${pairCode}`);
  if (pairUrl) console.log(`Open on phone or desktop: ${pairUrl}`);
  console.log("Enter this code at https://build.trelis.com (or scan the QR code).");
  console.log("Press 'p' for a fresh code, or Ctrl+C to stop.\n");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.version) {
    console.log(PKG_VERSION);
    return;
  }

  if (opts.command === "install") {
    loadOrCreateToken(opts.token);
    const info = installBackgroundService({
      cwd: process.cwd(),
      repos: opts.repos,
      workspaces: opts.workspaces,
      machine: opts.machine === os.hostname() ? "" : opts.machine,
      server: opts.server === DEFAULT_RELAY_URL ? "" : opts.server,
      order: opts.order === DEFAULT_WORKER_ORDER.join(",") ? "" : opts.order,
    });
    console.log(`Installed background runner (${info.platform}).`);
    console.log(`Service: ${info.serviceFile}`);
    console.log(`Logs:    ${info.logFile}`);
    console.log("You can close this terminal now. Run `npx trelis-build status` or `npx trelis-build uninstall` anytime.");
    return;
  }

  if (opts.command === "uninstall") {
    const info = uninstallBackgroundService();
    console.log(`Stopped and removed background runner (${info.serviceFile}).`);
    return;
  }

  if (opts.command === "status") {
    const st = backgroundServiceStatus();
    console.log(`Installed: ${st.installed ? "yes" : "no"}`);
    console.log(`Running:   ${st.running ? "yes" : "no"}`);
    if (st.serviceFile) console.log(`Service:   ${st.serviceFile}`);
    console.log(`Logs:      ${st.logFile}`);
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
  const usageSnaps = manager.getUsage();
  const threadCount = manager.listThreads().length;

  console.log("\nBuild with Voice: Runner Starting");
  console.log(`Machine:  ${opts.machine}`);
  console.log(`Repos:    ${repos.map((r) => path.basename(r)).join(", ")}`);
  console.log(`Threads:  ${threadCount} discovered/active`);
  console.log("Providers:");
  for (const snap of usageSnaps) {
    const mark = snap.logged_in ? "OK" : "--";
    const plan = snap.plan ? ` (${snap.plan})` : "";
    console.log(`  [${mark}] ${snap.provider.padEnd(12)}${plan}  ${snap.quota_summary}`);
  }

  let printedOnce = false;
  const daemon = new RunnerDaemon({
    serverUrl: opts.server,
    token,
    machineName: opts.machine,
    manager,
    onPairCode: (code, pairUrl) => {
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
