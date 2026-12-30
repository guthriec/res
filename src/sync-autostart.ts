import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash } from "crypto";
import { execFileSync } from "child_process";

export interface AutostartUnit {
  /** launchd label or systemd unit name. */
  name: string;
  /** Where the unit file belongs. */
  filePath: string;
  contents: string;
}

export interface AutostartOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  nodePath?: string;
  cliPath?: string;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Quote one ExecStart argument, escaping systemd's `%` and `$` expansions. */
function quoteSystemd(value: string): string {
  return `"${value.replace(/[\\"]/g, "\\$&").replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
}

/**
 * Build the launchd agent (macOS) or systemd user unit (Linux) that runs
 * `res sync start` for a reservoir. Both restart it after a crash but not
 * after a clean exit, so `res sync stop` works.
 */
export function buildAutostartUnit(
  reservoirDir: string,
  options: AutostartOptions = {},
): AutostartUnit {
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? os.homedir();
  const dir = path.resolve(reservoirDir);
  const command = [
    options.nodePath ?? process.execPath,
    options.cliPath ?? path.join(__dirname, "cli.js"),
    "--dir",
    dir,
    "sync",
    "start",
  ];
  // One unit per reservoir, named so that two folders with the same name don't clash.
  const slug = path.basename(dir).toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const id = `${slug}-${createHash("sha256").update(dir).digest("hex").slice(0, 8)}`;

  if (platform === "darwin") {
    const name = `md.res.sync.${id}`;
    const logPath = path.join(home, "Library", "Logs", `res-sync-${id}.log`);
    return {
      name,
      filePath: path.join(home, "Library", "LaunchAgents", `${name}.plist`),
      contents: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(name)}</string>
  <key>ProgramArguments</key>
  <array>
${command.map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n")}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logPath)}</string>
</dict>
</plist>
`,
    };
  }

  if (platform === "linux") {
    const name = `res-sync-${id}.service`;
    return {
      name,
      filePath: path.join(home, ".config", "systemd", "user", name),
      contents: `[Unit]
Description=res sync for ${dir.replace(/%/g, "%%")}

[Service]
ExecStart=${command.map(quoteSystemd).join(" ")}
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`,
    };
  }

  throw new Error(`Auto-start is not supported on ${platform}; run 'res sync start' from your own service manager`);
}

function unloadLaunchAgent(name: string): void {
  try {
    execFileSync("launchctl", ["bootout", `gui/${process.getuid!()}/${name}`], { stdio: "ignore" });
  } catch {
    // not loaded
  }
}

/** Install and start the unit. Safe to re-run, e.g. after moving node or res. */
export function installAutostart(reservoirDir: string): AutostartUnit {
  const unit = buildAutostartUnit(reservoirDir);
  fs.mkdirSync(path.dirname(unit.filePath), { recursive: true });
  fs.writeFileSync(unit.filePath, unit.contents, "utf-8");
  if (process.platform === "darwin") {
    unloadLaunchAgent(unit.name);
    execFileSync("launchctl", ["bootstrap", `gui/${process.getuid!()}`, unit.filePath], { stdio: "inherit" });
  } else {
    execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "inherit" });
    execFileSync("systemctl", ["--user", "enable", unit.name], { stdio: "inherit" });
    execFileSync("systemctl", ["--user", "restart", unit.name], { stdio: "inherit" });
  }
  return unit;
}

/** Stop and remove the unit. Returns false if it was not installed. */
export function uninstallAutostart(reservoirDir: string): boolean {
  const unit = buildAutostartUnit(reservoirDir);
  if (!fs.existsSync(unit.filePath)) return false;
  if (process.platform === "darwin") {
    unloadLaunchAgent(unit.name);
  } else {
    execFileSync("systemctl", ["--user", "disable", "--now", unit.name], { stdio: "inherit" });
  }
  fs.rmSync(unit.filePath);
  return true;
}
