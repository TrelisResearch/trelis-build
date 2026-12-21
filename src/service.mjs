/**
 * Background daemon management for macOS (launchd LaunchAgent) and Linux (systemd --user).
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAC_LABEL = "com.trelis.build";
const LINUX_UNIT = "trelis-build.service";

export function logFilePath(homeDir = os.homedir()) {
  return path.join(homeDir, ".cache", "trelis-build", "runner.log");
}

function macPlistPath(homeDir = os.homedir()) {
  return path.join(homeDir, "Library", "LaunchAgents", `${MAC_LABEL}.plist`);
}

function linuxUnitPath(homeDir = os.homedir()) {
  return path.join(homeDir, ".config", "systemd", "user", LINUX_UNIT);
}

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildServiceArgs({ workspaces = [], repos = [], machine = "", server = "", order = "" } = {}) {
  const args = ["--foreground", "--no-qr"];
  for (const r of repos) args.push("--repo", path.resolve(r));
  for (const w of workspaces) args.push("--workspace", path.resolve(w));
  if (machine) args.push("--machine", machine);
  if (server) args.push("--server", server);
  if (order) args.push("--order", order);
  return args;
}

function resolveRunnerInvocation(serviceArgs) {
  const nodeBin = process.execPath;
  const nodeDir = path.dirname(nodeBin);
  const npxBin = path.join(nodeDir, process.platform === "win32" ? "npx.cmd" : "npx");
  const scriptPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
  // If running from npx's ephemeral cache, invoke npx so the service survives cache pruning.
  if (scriptPath && !scriptPath.includes(`${path.sep}_npx${path.sep}`) && fs.existsSync(scriptPath)) {
    return [nodeBin, scriptPath, ...serviceArgs];
  }
  if (fs.existsSync(npxBin)) {
    return [npxBin, "--yes", "trelis-build", ...serviceArgs];
  }
  return ["npx", "--yes", "trelis-build", ...serviceArgs];
}

function buildServicePath(homeDir = os.homedir()) {
  const parts = [
    path.dirname(process.execPath),
    path.join(homeDir, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  return Array.from(new Set(parts.filter(Boolean))).join(path.delimiter);
}

export function renderMacPlist({ cmdArgs, cwd, logFile, envPath }) {
  const argsXml = cmdArgs.map((a) => `    <string>${xmlEscape(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MAC_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(envPath)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logFile)}</string>
</dict>
</plist>
`;
}

export function renderLinuxUnit({ cmdArgs, cwd, logFile, envPath }) {
  const execStart = cmdArgs.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ");
  return `[Unit]
Description=Trelis Build with Voice Local Runner
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${cwd}
Environment=PATH=${envPath}
ExecStart=${execStart}
Restart=always
RestartSec=3
StandardOutput=append:${logFile}
StandardError=append:${logFile}

[Install]
WantedBy=default.target
`;
}

export function installBackgroundService({
  cwd = process.cwd(),
  repos = [],
  workspaces = [],
  machine = "",
  server = "",
  order = "",
  homeDir = os.homedir(),
} = {}) {
  const logFile = logFilePath(homeDir);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const effectiveWorkspaces = repos.length || workspaces.length ? workspaces : [cwd];
  const serviceArgs = buildServiceArgs({ workspaces: effectiveWorkspaces, repos, machine, server, order });
  const cmdArgs = resolveRunnerInvocation(serviceArgs);
  const envPath = buildServicePath(homeDir);

  if (process.platform === "darwin") {
    const plist = macPlistPath(homeDir);
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, renderMacPlist({ cmdArgs, cwd, logFile, envPath }), "utf8");
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    spawnSync("launchctl", ["bootout", `gui/${uid}`, plist], { stdio: "ignore" });
    const boot = spawnSync("launchctl", ["bootstrap", `gui/${uid}`, plist], { encoding: "utf8" });
    if (boot.status !== 0) {
      spawnSync("launchctl", ["load", "-w", plist], { stdio: "inherit" });
    }
    return { platform: "darwin", serviceFile: plist, logFile };
  }

  if (process.platform === "linux") {
    const unit = linuxUnitPath(homeDir);
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.writeFileSync(unit, renderLinuxUnit({ cmdArgs, cwd, logFile, envPath }), "utf8");
    spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
    spawnSync("systemctl", ["--user", "enable", "--now", LINUX_UNIT], { stdio: "inherit" });
    return { platform: "linux", serviceFile: unit, logFile };
  }

  throw new Error(`Background service install is supported on macOS and Linux (got ${process.platform}).`);
}

export function uninstallBackgroundService({ homeDir = os.homedir() } = {}) {
  if (process.platform === "darwin") {
    const plist = macPlistPath(homeDir);
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    spawnSync("launchctl", ["bootout", `gui/${uid}`, plist], { stdio: "ignore" });
    spawnSync("launchctl", ["unload", "-w", plist], { stdio: "ignore" });
    try {
      fs.unlinkSync(plist);
    } catch {
      // ignore
    }
    return { platform: "darwin", serviceFile: plist };
  }

  if (process.platform === "linux") {
    const unit = linuxUnitPath(homeDir);
    spawnSync("systemctl", ["--user", "disable", "--now", LINUX_UNIT], { stdio: "ignore" });
    try {
      fs.unlinkSync(unit);
    } catch {
      // ignore
    }
    spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
    return { platform: "linux", serviceFile: unit };
  }

  throw new Error(`Unsupported platform: ${process.platform}`);
}

export function backgroundServiceStatus({ homeDir = os.homedir() } = {}) {
  const logFile = logFilePath(homeDir);
  if (process.platform === "darwin") {
    const plist = macPlistPath(homeDir);
    const installed = fs.existsSync(plist);
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    const res = spawnSync("launchctl", ["print", `gui/${uid}/${MAC_LABEL}`], { encoding: "utf8" });
    const running = res.status === 0 && /state = running/i.test(res.stdout || "");
    return { platform: "darwin", installed, running, serviceFile: plist, logFile };
  }
  if (process.platform === "linux") {
    const unit = linuxUnitPath(homeDir);
    const installed = fs.existsSync(unit);
    const res = spawnSync("systemctl", ["--user", "is-active", LINUX_UNIT], { encoding: "utf8" });
    const running = res.status === 0 && (res.stdout || "").trim() === "active";
    return { platform: "linux", installed, running, serviceFile: unit, logFile };
  }
  return { platform: process.platform, installed: false, running: false, serviceFile: "", logFile };
}
