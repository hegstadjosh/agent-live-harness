#!/usr/bin/env node

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);
const installed = packageRoot.split(sep).includes("node_modules");
const defaultPort = 3040;
const defaultDaemonPort = 4318;
const supportsProcessGroups = process.platform !== "win32";

function loadLocalEnvFiles(dirs) {
  for (const name of [".env.local", ".env"]) {
    for (const dir of new Set(dirs.map((dir) => resolve(dir)))) {
      let entries;
      try {
        entries = Object.entries(parseEnv(readFileSync(join(dir, name), "utf8")));
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw new Error(`Could not load ${name}. Check its permissions and KEY=VALUE syntax.`);
      }
      for (const [key, value] of entries) {
        if (process.env[key] === undefined || process.env[key] === "") process.env[key] = value;
      }
    }
  }
}

const usage = `Usage: agent-live-harness <command>

  setup [--preset <path>] [--dry-run]
    Discover local projects and rules for the interactive setup checklist.
  start [--hours 24] [--preset <path>] [--port 3040] [--daemon-port 4318]
    Start the local daemon and cockpit together.
  import <jsonPath> [--daemon-port 4318]
    Import a Chat Recap preset, ReportV2, or local export.
  status [--daemon-port 4318]
    Show the local daemon's health and session count.

Run agent-live-harness --help to see this help.
`;

function absolutePath(path) {
  return path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : resolve(path);
}

function childEnv() {
  const dataDir = existsSync(join(packageRoot, ".git"))
    ? join(packageRoot, ".data")
    : join(homedir(), ".agent-live-harness");
  return {
    ...process.env,
    HARNESS_DB_PATH: process.env.HARNESS_DB_PATH
      ? absolutePath(process.env.HARNESS_DB_PATH)
      : join(dataDir, "live-harness.sqlite"),
  };
}

function integerOption(value, flag, min, max) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < min || number > max) {
    throw new Error(`${flag} must be an integer from ${min} to ${max}.`);
  }
  return number;
}

function loopback(port) {
  return `http://127.0.0.1:${port}`;
}

async function withProject(run, stage = installed) {
  if (!stage) return run(packageRoot);

  // Type stripping rejects node_modules, and Next dev writes generated files in its project directory.
  const root = await mkdtemp(join(tmpdir(), "agent-live-harness-"));
  try {
    const paths = ["app", "public", "scripts", "skills", "src", "package.json", "next.config.ts", "postcss.config.mjs", "tsconfig.json"];
    await Promise.all(paths.map((path) => cp(join(packageRoot, path), join(root, path), { recursive: true })));

    // npm may hoist dependencies beside the package or install them below it.
    const { dependencies } = require("../package.json");
    await Promise.all(Object.keys(dependencies).map(async (name) => {
      const target = require.resolve.paths(name)
        ?.map((path) => join(path, name))
        .find((path) => existsSync(join(path, "package.json")));
      if (!target) throw new Error(`Missing installed dependency: ${name}.`);
      const link = join(root, "node_modules", name);
      await mkdir(dirname(link), { recursive: true });
      await symlink(target, link, "junction");
    }));

    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function launch(label, args, { env, cwd, supervised = false }) {
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    stdio: "inherit",
    detached: supervised && supportsProcessGroups,
  });
  const finished = new Promise((resolveResult) => {
    child.once("error", (error) => resolveResult({ label, error }));
    child.once("close", (code, signal) => resolveResult({ label, code, signal }));
  });
  return { child, finished };
}

function daemonArgs(root, args) {
  return ["--experimental-strip-types", join(root, "scripts", "harness-daemon.mjs"), ...args];
}

function checkExit({ label, error, code, signal }) {
  if (error) throw new Error(`${label}: ${error.message}`);
  if (code !== 0) throw new Error(`${label} exited with ${signal ?? `code ${code}`}.`);
}

async function runDaemon(args) {
  await withProject(async (root) => {
    const { finished } = launch("Daemon", daemonArgs(root, args), { env: childEnv(), cwd: process.cwd() });
    checkExit(await finished);
  });
}

async function start(root, { hours, preset, port, "daemon-port": daemonPortValue }) {
  const lookback = integerOption(hours ?? "24", "--hours", 1, 168);
  const cockpitPort = integerOption(port ?? String(defaultPort), "--port", 1024, 65535);
  const daemonPort = parseDaemonPort(daemonPortValue);
  if (cockpitPort === daemonPort) throw new Error("The cockpit and daemon need different ports.");

  const nextBin = require.resolve("next/dist/bin/next");
  const env = { ...childEnv(), HARNESS_DAEMON_URL: loopback(daemonPort) };
  const recapArgs = preset ? ["--recap-report", absolutePath(preset)] : [];
  const daemonRoot = installed ? root : packageRoot;
  const children = [
    launch("Daemon", daemonArgs(daemonRoot, ["--hours", String(lookback), "--port", String(daemonPort), ...recapArgs]), {
      env, cwd: process.cwd(), supervised: true,
    }),
    launch("Cockpit", [nextBin, "dev", "--webpack", "--hostname", "127.0.0.1", "--port", String(cockpitPort)], {
      env: { ...env, NEXT_TELEMETRY_DISABLED: "1" }, cwd: root, supervised: true,
    }),
  ];

  function signalChildren(signal) {
    for (const { child } of children) {
      if (!child.pid) continue;
      try {
        if (supportsProcessGroups) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (error) {
        if (error.code !== "ESRCH") console.error(error.message);
      }
    }
  }

  let stopSignal;
  let killTimer;
  function stop(signal) {
    if (stopSignal) return;
    stopSignal = signal;
    signalChildren(signal);
    killTimer = setTimeout(() => signalChildren("SIGKILL"), 5000);
  }

  const onInterrupt = () => stop("SIGINT");
  const onTerminate = () => stop("SIGTERM");
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  console.log(`Starting the cockpit at ${loopback(cockpitPort)}/live`);

  try {
    const firstExit = await Promise.race(children.map(({ finished }) => finished));
    const interrupted = Boolean(stopSignal);
    stop("SIGTERM");
    await Promise.all(children.map(({ finished }) => finished));
    if (!interrupted) {
      checkExit(firstExit);
      throw new Error(`${firstExit.label} stopped unexpectedly.`);
    }
  } finally {
    clearTimeout(killTimer);
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  }
}

function parseDaemonPort(value) {
  return integerOption(value ?? String(defaultDaemonPort), "--daemon-port", 1024, 65535);
}

async function daemonHealth(origin) {
  const response = await fetch(`${origin}/health`, {
    redirect: "error",
    signal: AbortSignal.timeout(2500),
  });
  if (!response.ok) throw new Error(`Daemon health check returned HTTP ${response.status}.`);
  const result = await response.json();
  if (result.ok !== true || result.service !== "agent-live-harness") {
    throw new Error(`Unexpected daemon health response from ${origin}.`);
  }
  return result;
}

function isDaemonUnreachable(error) {
  return error.cause?.code === "ECONNREFUSED" || error.name === "TimeoutError";
}

async function importRecap(path, origin) {
  const filePath = absolutePath(path);
  const file = await stat(filePath);
  if (!file.isFile()) throw new Error("Provide a JSON file to import.");

  try {
    await daemonHealth(origin);
  } catch (error) {
    if (!isDaemonUnreachable(error)) throw error;
    await runDaemon(["--import-recap", filePath, "--setup"]);
    return;
  }

  // The daemon can read larger exports directly from the same machine.
  const body = file.size > 20 * 1024 * 1024
    ? JSON.stringify({ filePath })
    : await readFile(filePath, "utf8");
  const response = await fetch(`${origin}/api/v1/recap-import`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  const result = await response.json();
  if (!response.ok || result.ok !== true || result.imported !== true) {
    throw new Error(result.error ?? `Import failed with HTTP ${response.status}.`);
  }
  console.log(JSON.stringify({
    imported: true,
    sourceKind: result.profile?.sourceKind,
    watchTriggerCount: result.profile?.watchTriggerCount ?? result.profile?.watchTriggers?.length,
    historicalSamplesCount: result.profile?.historicalSamplesCount,
  }, null, 2));
}

const daemonPortOption = { "daemon-port": { type: "string" } };
const commandOptions = {
  setup: { preset: { type: "string" }, "dry-run": { type: "boolean" } },
  start: { hours: { type: "string" }, preset: { type: "string" }, port: { type: "string" }, ...daemonPortOption },
  import: daemonPortOption,
  status: daemonPortOption,
};

async function main([command, ...args]) {
  if (!command || ["--help", "-h", "help"].includes(command)) {
    console.log(usage);
    return;
  }
  if (!Object.hasOwn(commandOptions, command)) throw new Error(`Unknown command: ${command}.`);

  const { values, positionals } = parseArgs({
    args,
    options: { ...commandOptions[command], help: { type: "boolean", short: "h" } },
    allowPositionals: command === "import",
  });
  if (values.help) {
    console.log(usage);
    return;
  }

  // Load before staging the project so both child processes inherit the settings.
  loadLocalEnvFiles([process.cwd(), packageRoot]);

  switch (command) {
    case "setup": {
      const recapArgs = values.preset ? ["--recap-report", absolutePath(values.preset)] : [];
      await runDaemon(["--setup", ...recapArgs, ...(values["dry-run"] ? ["--dry-run"] : [])]);
      if (values["dry-run"]) console.log("Run setup without --dry-run to save the discovered projects and rules.");
      const startCommand = installed ? "npx agent-live-harness start" : "npm run harness";
      console.log(`Start the cockpit with ${startCommand}, then finish setup at ${loopback(defaultPort)}/live?setup=1`);
      break;
    }
    case "start":
      await withProject((root) => start(root, values), true);
      break;
    case "import":
      if (positionals.length !== 1) throw new Error("Import requires exactly one JSON path.");
      await importRecap(positionals[0], loopback(parseDaemonPort(values["daemon-port"])));
      break;
    case "status": {
      const origin = loopback(parseDaemonPort(values["daemon-port"]));
      try {
        const { service, mode, totalSessions, updatedAt } = await daemonHealth(origin);
        console.log(JSON.stringify({ ok: true, service, mode, totalSessions, updatedAt }, null, 2));
      } catch (error) {
        if (!isDaemonUnreachable(error)) throw error;
        console.log(JSON.stringify({ ok: false, status: "offline", url: origin }));
        process.exitCode = 1;
      }
      break;
    }
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`agent-live-harness: ${error.message}`);
  process.exitCode = 1;
});
