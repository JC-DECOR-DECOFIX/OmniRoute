import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  readPidFile,
  isPidRunning,
  cleanupPidFile,
  killAllSubprocesses,
  sleep,
  isPortListening,
} from "../utils/pid.mjs";
import { t } from "../i18n.mjs";
import { stopProcessGracefully } from "../../../src/shared/platform/windowsProcess.ts";

const execFileAsync = promisify(execFile);

export function registerStop(program) {
  program
    .command("stop")
    .description(t("stop.description"))
    .action(async (opts) => {
      const exitCode = await runStopCommand(opts);
      if (exitCode !== 0) process.exit(exitCode);
    });
}

export async function runStopCommand(opts = {}, deps = {}) {
  const pid = readPidFile("server");
  // #9455: when the server was started with a supervisor (the default), killing only
  // the child lets the supervisor respawn it immediately. The supervisor's PID is
  // persisted separately by serve.mjs; SIGTERM it FIRST so its handler sets
  // isShuttingDown=true and stops the child cleanly without respawning.
  const supervisorPid = readPidFile("supervisor");

  if (pid && isPidRunning(pid)) {
    console.log(t("stop.stopping", { pid }));
    try {
      if (supervisorPid && isPidRunning(supervisorPid)) {
        try {
          process.kill(supervisorPid, "SIGTERM");
        } catch {}
        // Give the supervisor a moment to cascade the shutdown to its child so we
        // don't race the child kill against the supervisor's own child stop.
        await sleep(300);
      }

      // #8045: on win32, process.kill(pid, "SIGTERM") unconditionally force-terminates
      // the target instead of delivering an interceptable signal, racing (and beating)
      // the server's own async graceful shutdown / WAL checkpoint. stopProcessGracefully
      // skips the immediate SIGTERM on win32 and just polls before escalating to SIGKILL.
      if (isPidRunning(pid)) {
        await stopProcessGracefully({ pid, timeoutMs: 5000, isPidRunning, sleep });
      }

      killAllSubprocesses();
      cleanupPidFile("server");
      cleanupPidFile("supervisor");
      console.log(t("stop.stopped"));
      return 0;
    } catch (err) {
      console.error(
        t("common.error", { message: err instanceof Error ? err.message : String(err) })
      );
      return 1;
    }
  }

  const port = opts.port ? parseInt(String(opts.port), 10) : 20128;
  if (pid === null) {
    console.log(t("stop.portFallback"));
    // #9455: a stale supervisor PID file would let the port-fallback stop also
    // leave the supervisor running and respawning. Stop it first.
    if (supervisorPid && isPidRunning(supervisorPid)) {
      try {
        process.kill(supervisorPid, "SIGTERM");
      } catch {}
    }
    const portFreed = await killByPort(port, deps);
    killAllSubprocesses();
    cleanupPidFile("server");
    cleanupPidFile("supervisor");
    // #9455: only report success when the port is actually free — previously stop
    // printed "Server stopped." even when killByPort was a no-op (win32).
    if (!portFreed) {
      console.error(t("stop.portHeld", { port }));
      return 1;
    }
    console.log(t("stop.stopped"));
    return 0;
  }

  console.log(t("stop.notRunning"));
  return 0;
}

/**
 * Stop the server listening on `port`. Returns true only once the port is seen free, false when
 * something still holds it.
 *
 * #9455: previously this was a no-op on win32 (`if (win32) return;`) yet the
 * caller still reported "Server stopped." — a lie. The win32 branch now uses
 * `netstat -ano` to find LISTENING PIDs, mirroring the POSIX `lsof` path.
 */
export async function killByPort(port, deps = {}) {
  const exec = deps.execFileAsync || execWithTimeout;
  const kill = deps.processKill || ((p, sig) => process.kill(p, sig));
  const wait = deps.sleep || sleep;
  const portOpen = deps.isPortListening || isPortListening;
  const win32 = (deps.platform || process.platform) === "win32";
  const list = win32 ? listListenersWin32 : listListenersPosix;
  const nameOf = win32 ? processNameWin32 : processNamePosix;

  let targets = null;
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    const pids = await list(port, exec);
    if (pids === null) return !(await portOpen(port));
    if (pids.length === 0) return true;

    const signalled = [];
    for (const pid of pids) {
      // SIGKILL is only for a server that has already ignored SIGTERM.
      if (targets && !targets.includes(pid)) continue;
      // Identify right before each signal: a PID can be reused while we wait.
      const name = await nameOf(pid, exec);
      if (!name || !SERVER_PROCESS.test(name)) continue;
      signalled.push(pid);
      try {
        kill(pid, signal);
      } catch {}
    }
    if (signalled.length === 0) return false;
    targets = signalled;

    for (let attempt = 0; attempt < 20; attempt++) {
      await wait(250);
      const left = await list(port, exec);
      if (left === null) return !(await portOpen(port));
      if (left.length === 0) return true;
    }
  }
  return false;
}

/**
 * What an OmniRoute server runs as: Node (whose main thread is named `MainThread` on Linux), Bun,
 * Next's own title, or the desktop app. Anything else is left alone, above all a tunnel (`ssh -L`,
 * Plink) that leads to an OmniRoute on another machine.
 */
const SERVER_PROCESS =
  /^(?:(?!sshd?:).*[\\/])?(?:node|nodejs|bun|next-server|mainthread|omniroute|electron)\b[^\\/]*$/i;

function execWithTimeout(command, args) {
  return execFileAsync(command, args, { timeout: 10_000 });
}

/**
 * PIDs listening on `port`, or null when that cannot be told. Only the listener is a server: a bare
 * `lsof -ti :PORT` also prints every process with an open connection to the port, so it used to
 * terminate the clients too: coding agents mid-turn.
 */
async function listListenersPosix(port, exec) {
  try {
    const { stdout } = await exec("lsof", ["-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"]);
    return stdout
      .trim()
      .split("\n")
      .map((p) => parseInt(p, 10))
      .filter((p) => Number.isFinite(p) && p > 0);
  } catch (err) {
    // lsof exits 1 with no output when nothing matches.
    return err?.code === 1 && !err.stdout ? [] : null;
  }
}

async function listListenersWin32(port, exec) {
  try {
    const { stdout } = await exec("netstat", ["-ano"]);
    return parseNetstatPids(stdout, port);
  } catch {
    return null;
  }
}

async function processNamePosix(pid, exec) {
  try {
    const { stdout } = await exec("ps", ["-p", String(pid), "-o", "comm="]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** `tasklist` prints `"node.exe","1234",...`, or an unquoted notice when nothing matches. */
async function processNameWin32(pid, exec) {
  try {
    const { stdout } = await exec("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
    return /^\s*"([^"]+)"/.exec(stdout)?.[1] ?? null;
  } catch {
    return null;
  }
}

function parseNetstatPids(stdout, port) {
  const portCol = `:${port}`;
  const pids = [];
  for (const line of stdout.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    // Expected columns: Proto LocalAddress ForeignAddress State PID
    if (cols.length < 5) continue;
    if (cols[0] !== "TCP" && cols[0] !== "TCPv6") continue;
    const local = cols[1] || "";
    if (!local.endsWith(portCol)) continue;
    if ((cols[cols.length - 2] || "").toUpperCase() !== "LISTENING") continue;
    const pid = parseInt(cols[cols.length - 1], 10);
    if (Number.isFinite(pid) && pid > 0 && !pids.includes(pid)) pids.push(pid);
  }
  return pids;
}
