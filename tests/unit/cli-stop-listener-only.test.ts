import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";

type Exec = (cmd: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
type Signal = [pid: number, signal: string | number];
type KillByPort = (
  port: number,
  deps?: {
    platform?: string;
    execFileAsync?: Exec;
    processKill?: (pid: number, signal: string | number) => boolean;
    isPidRunning?: (pid: number) => boolean;
    sleep?: (ms: number) => Promise<void>;
  }
) => Promise<boolean>;

const { killByPort } = (await import("../../bin/cli/commands/stop.mjs")) as unknown as {
  killByPort: KillByPort;
};

/** Records the signals instead of sending them, so a mistake here cannot reach any process. */
function recordSignals() {
  const signals: Signal[] = [];
  return {
    signals,
    deps: {
      processKill: (pid: number, signal: string | number) => {
        signals.push([pid, signal]);
        return true;
      },
      isPidRunning: () => false,
      sleep: async () => {},
    },
  };
}

test("killByPort asks lsof for listeners only", async () => {
  const commands: string[][] = [];
  const { signals, deps } = recordSignals();
  const freed = await killByPort(20128, {
    ...deps,
    platform: "darwin",
    execFileAsync: async (cmd, args) => {
      commands.push([cmd, ...args]);
      return { stdout: "1000001\n", stderr: "" };
    },
  });
  assert.equal(freed, true);
  assert.deepEqual(commands, [["lsof", "-nP", "-t", "-iTCP:20128", "-sTCP:LISTEN"]]);
  assert.deepEqual(signals, [[1000001, "SIGTERM"]]);
});

function hasLsof() {
  try {
    execFileSync("/bin/sh", ["-c", "command -v lsof"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

test("killByPort signals the listener and not a connected client", async (t) => {
  if (process.platform === "win32" || !hasLsof()) return t.skip("needs lsof");
  const children: ChildProcess[] = [];
  const run = async (code: string) => {
    const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "inherit"] });
    children.push(child);
    const [line] = await once(child.stdout!, "data", { signal: AbortSignal.timeout(10_000) });
    return { pid: child.pid!, line: String(line).trim() };
  };
  try {
    const server = await run(
      `const s=require("net").createServer(c=>c.on("error",()=>{}));s.listen(0,"127.0.0.1",()=>console.log(s.address().port))`
    );
    const port = Number(server.line);
    assert.ok(port > 0);
    await run(
      `const c=require("net").connect(${port},"127.0.0.1",()=>console.log("up"));c.on("error",()=>{});setInterval(()=>{},1e3)`
    );
    const { signals, deps } = recordSignals();
    await killByPort(port, {
      ...deps,
      execFileAsync: (cmd, args) => promisify(execFile)(cmd, args, { timeout: 10_000 }),
    });
    assert.deepEqual(signals, [[server.pid, "SIGTERM"]]);
  } finally {
    for (const child of children) child.kill("SIGKILL");
  }
});
