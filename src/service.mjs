/**
 * Background daemon management for macOS (launchd LaunchAgent) and Linux (systemd --user).
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAC_LABEL = "com.trelis.build";
const LINUX_UNIT = "trelis-build.service";
const AG_SIDECAR_ID = "trelis-build";

export function logFilePath(homeDir = os.homedir()) {
  return path.join(homeDir, ".cache", "trelis-build", "runner.log");
}

function agConfigPath(homeDir = os.homedir()) {
  return path.join(homeDir, ".gemini", "config", "config.json");
}

function agSidecarJsonPath(homeDir = os.homedir()) {
  return path.join(homeDir, ".gemini", "config", "sidecars", AG_SIDECAR_ID, "sidecar.json");
}

export function findAntigravityProjectId(homeDir = os.homedir()) {
  try {
    const cfg = JSON.parse(fs.readFileSync(agConfigPath(homeDir), "utf8"));
    const sidecars = cfg?.sidecars || {};
    for (const entry of Object.values(sidecars)) {
      if (entry && entry.enabled && typeof entry.projectId === "string" && entry.projectId.trim()) {
        return entry.projectId.trim();
      }
    }
  } catch {
    // fall through
  }
  const projDir = path.join(homeDir, ".gemini", "config", "projects");
  try {
    const files = fs.readdirSync(projDir).filter((f) => f.endsWith(".json")).sort();
    if (files.length) return files[0].replace(/\.json$/i, "");
  } catch {
    // ignore
  }
  return "";
}

export function renderAntigravitySidecar({ cmdArgs, cwd, logFile, envPath }) {
  const quoted = cmdArgs.map((a) => JSON.stringify(a)).join(" ");
  const cmd = `export PATH=${JSON.stringify(envPath)}:"$PATH"; cd ${JSON.stringify(cwd)} && exec ${quoted} >> ${JSON.stringify(logFile)} 2>&1`;
  return JSON.stringify(
    {
      display_name: "Trelis Build with Voice",
      description: "Local voice runner for Build with Voice with live Antigravity App conversation support.",
      command: "bash",
      args: ["-c", cmd],
      restart_policy: "always",
    },
    null,
    2,
  );
}

export function antigravitySidecarStatus({ homeDir = os.homedir() } = {}) {
  const sidecarFile = agSidecarJsonPath(homeDir);
  const installed = fs.existsSync(sidecarFile);
  let enabled = false;
  let projectId = "";
  try {
    const cfg = JSON.parse(fs.readFileSync(agConfigPath(homeDir), "utf8"));
    const entry = cfg?.sidecars?.[AG_SIDECAR_ID];
    enabled = Boolean(entry?.enabled);
    projectId = String(entry?.projectId || "");
  } catch {
    // ignore
  }
  return { installed, enabled, projectId, sidecarFile };
}

export function installAntigravitySidecar({
  cwd = process.cwd(),
  repos = [],
  workspaces = [],
  machine = "",
  server = "",
  order = "",
  projectId = "",
  homeDir = os.homedir(),
} = {}) {
  const cfgFile = agConfigPath(homeDir);
  if (!fs.existsSync(cfgFile)) {
    throw new Error(`Antigravity config not found at ${cfgFile}`);
  }
  const pid = projectId.trim() || findAntigravityProjectId(homeDir);
  if (!pid) {
    throw new Error("Could not find an Antigravity project ID. Pass --project-id <uuid>.");
  }
  const logFile = logFilePath(homeDir);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const effectiveWorkspaces = repos.length || workspaces.length ? workspaces : [cwd];
  const serviceArgs = buildServiceArgs({ workspaces: effectiveWorkspaces, repos, machine, server, order });
  const cmdArgs = resolveRunnerInvocation(serviceArgs);
  const envPath = buildServicePath(homeDir);

  const sidecarFile = agSidecarJsonPath(homeDir);
  fs.mkdirSync(path.dirname(sidecarFile), { recursive: true });
  fs.writeFileSync(sidecarFile, `${renderAntigravitySidecar({ cmdArgs, cwd, logFile, envPath })}\n`, "utf8");

  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  cfg.sidecars = cfg.sidecars && typeof cfg.sidecars === "object" ? cfg.sidecars : {};
  cfg.sidecars[AG_SIDECAR_ID] = {
    enabled: true,
    projectId: pid,
    schemaVersion: 1,
  };
  const tmp = `${cfgFile}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, cfgFile);

  // Stop any duplicate OS-level systemd/launchd unit so only the Antigravity sidecar runs.
  try {
    uninstallOsServiceOnly({ homeDir });
  } catch {
    // ignore
  }
  return { platform: "antigravity-sidecar", serviceFile: sidecarFile, projectId: pid, logFile };
}

export function uninstallAntigravitySidecar({ homeDir = os.homedir() } = {}) {
  const sidecarFile = agSidecarJsonPath(homeDir);
  try {
    fs.unlinkSync(sidecarFile);
  } catch {
    // ignore
  }
  const cfgFile = agConfigPath(homeDir);
  try {
    if (fs.existsSync(cfgFile)) {
      const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
      if (cfg?.sidecars && AG_SIDECAR_ID in cfg.sidecars) {
        delete cfg.sidecars[AG_SIDECAR_ID];
        const tmp = `${cfgFile}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
        fs.renameSync(tmp, cfgFile);
      }
    }
  } catch {
    // ignore
  }
  return { sidecarFile };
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
  projectId = "",
  preferSidecar = true,
  homeDir = os.homedir(),
} = {}) {
  if (preferSidecar && fs.existsSync(agConfigPath(homeDir)) && (projectId || findAntigravityProjectId(homeDir))) {
    return installAntigravitySidecar({ cwd, repos, workspaces, machine, server, order, projectId, homeDir });
  }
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

function uninstallOsServiceOnly({ homeDir = os.homedir() } = {}) {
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

  return { platform: process.platform, serviceFile: "" };
}

export function uninstallBackgroundService({ homeDir = os.homedir() } = {}) {
  uninstallAntigravitySidecar({ homeDir });
  return uninstallOsServiceOnly({ homeDir });
}

export function backgroundServiceStatus({ homeDir = os.homedir() } = {}) {
  const logFile = logFilePath(homeDir);
  const sidecar = antigravitySidecarStatus({ homeDir });
  if (sidecar.installed && sidecar.enabled) {
    return {
      platform: "antigravity-sidecar",
      installed: true,
      running: true,
      serviceFile: sidecar.sidecarFile,
      projectId: sidecar.projectId,
      logFile,
    };
  }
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
