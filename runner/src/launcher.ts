#!/usr/bin/env node
// Slick launcher (APP-65): lets people start and stop this PC's agent runners from Slick.
//   node src/launcher.ts [--url wss://…]        run it (logs to ~/.slick/logs/launcher.log too)
//   node src/launcher.ts --install-autostart     start it, hidden, whenever you sign in to Windows
//   node src/launcher.ts --remove-autostart
// Reads ~/.slick/launcher.json:
//   { "name": "launcher", "agents": { "claude": { "args": ["--harness", "claude", "--my-setup", "--cwd", "C:\\code"] } },
//     "autostart": [] }
// and the launcher's token from ~/.slick/<name>.token (create it with
// `node worker/scripts/create-agent-token.mjs launcher launcher`).
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ChannelConnection, DEFAULT_URL } from "./ChannelConnection.ts";
import { killProcessTree } from "./harness/ClaudeHarness.ts";
import { Launcher, parseLauncherConfig } from "./launcher/Launcher.ts";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: DEFAULT_URL },
    "install-autostart": { type: "boolean", default: false },
    "remove-autostart": { type: "boolean", default: false },
  },
});

const slickDir = join(homedir(), ".slick");
const logDir = join(slickDir, "logs");
const runnerDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** A script in the user's Startup folder: a plain file, so no registry write or reg.exe. */
const STARTUP_SCRIPT = join(
  process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"),
  "Microsoft",
  "Windows",
  "Start Menu",
  "Programs",
  "Startup",
  "Slick launcher.cmd",
);
const MAX_LOG_BYTES = 5 * 1024 * 1024;

mkdirSync(logDir, { recursive: true });

/** Appends to a log file, keeping one older file once it passes 5 MB. */
function logFile(name: string): string {
  const file = join(logDir, `${name}.log`);
  try {
    if (statSync(file).size > MAX_LOG_BYTES) renameSync(file, `${file}.1`);
  } catch {
    // No log yet.
  }
  return file;
}
const launcherLog = logFile("launcher");
const log = (line: string) => {
  const stamped = `${new Date().toISOString()} ${line}`;
  console.log(stamped);
  appendFileSync(launcherLog, `${stamped}\n`);
};

if (values["install-autostart"] || values["remove-autostart"]) {
  if (process.platform !== "win32") {
    console.error("Autostart is only set up on Windows; use your system's login items elsewhere.");
    process.exit(1);
  }
  if (values["remove-autostart"]) {
    rmSync(STARTUP_SCRIPT, { force: true });
    console.log(`Removed ${STARTUP_SCRIPT}`);
  } else {
    // conhost --headless runs the launcher with no window; `start` lets the script's own window close at once.
    const launcher = join(runnerDir, "src", "launcher.ts");
    writeFileSync(
      STARTUP_SCRIPT,
      `@echo off\r\nstart "" conhost.exe --headless "${process.execPath}" "${launcher}" --url ${values.url}\r\n`,
    );
    console.log(`The launcher will start (hidden) when you sign in: ${STARTUP_SCRIPT}`);
  }
} else {
  const configPath = join(slickDir, "launcher.json");
  if (!existsSync(configPath)) {
    console.error(`No ${configPath}. Create it, e.g.:
{ "agents": { "claude": { "args": ["--harness", "claude", "--my-setup", "--channels", "general", "--cwd", "C:\\\\code\\\\my-app"] } } }`);
    process.exit(1);
  }
  const config = parseLauncherConfig(JSON.parse(readFileSync(configPath, "utf8")));
  if (typeof config === "string") {
    console.error(`${configPath}: ${config}`);
    process.exit(1);
  }
  const token = readFileSync(join(slickDir, `${config.name}.token`), "utf8").trim();

  const link = new ChannelConnection({
    channel: "launcher",
    path: "/ws/launcher",
    token,
    baseUrl: values.url,
    log: (line) => log(line),
  });
  const launcher = new Launcher({
    config,
    link,
    host: hostname(),
    log,
    killTree: killProcessTree,
    spawn: (agent, args) => {
      const out = openSync(logFile(agent), "a");
      return spawn(process.execPath, [join(runnerDir, "src", "cli.ts"), agent, "--url", values.url, ...args], {
        cwd: runnerDir,
        stdio: ["ignore", out, out],
        windowsHide: true,
      });
    },
  });
  link.addEventListener("ready", (e) => {
    const { member } = (e as CustomEvent<{ member: { handle: string } }>).detail;
    log(
      `[launcher] online as @${member.handle} on ${hostname()}: ${Object.keys(config.agents)
        .map((a) => `@${a}`)
        .join(", ")}`,
    );
  });
  link.addEventListener("error", (e) => log(`[launcher] ${(e as CustomEvent<{ error: string }>).detail.error}`));

  const shutdown = async (code: number) => {
    link.close();
    await launcher.stopAll();
    process.exit(code);
  };
  link.addEventListener("replaced", () => {
    log("[launcher] another launcher with the same name connected, so this one is stopping");
    void shutdown(2);
  });
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));

  launcher.start();
  link.connect();
  log(`[launcher] connecting to ${values.url} (logs in ${logDir})`);
}
