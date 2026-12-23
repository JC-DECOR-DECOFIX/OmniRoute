import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";

type Exec = (cmd: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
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

function fakes(listeners: Record<number, string>) {
  const signalled: number[] = [];
  const lsofArgs: string[][] = [];
  return {
    signalled,
    lsofArgs,
    deps: {
      platform: "darwin",
      execFileAsync: async (cmd: string, args: string[]) => {
        if (cmd === "lsof") {
          lsofArgs.push(args);
          return { stdout: `${Object.keys(listeners).join("\n")}\n`, stderr: "" };
        }
        return { stdout: `${listeners[Number(args[1])]}\n`, stderr: "" };
      },
      processKill: (pid: number) => {
        signalled.push(pid);
        return true;
      },
      isPidRunning: () => false,
      sleep: async () => {},
    },
  };
}

test("killByPort asks lsof for listeners only", async () => {
  const { deps, lsofArgs, signalled } = fakes({ 1000001: "/usr/local/bin/node" });
  assert.equal(await killByPort(20128, deps), true);
  assert.deepEqual(lsofArgs, [["-nP", "-t", "-iTCP:20128", "-sTCP:LISTEN"]]);
  assert.deepEqual(signalled, [1000001]);
});

test("killByPort leaves an ssh forward alone and does not claim the port is free", async () => {
  const { deps, signalled } = fakes({ 1000002: "/usr/bin/ssh" });
  assert.equal(await killByPort(20128, deps), false);
  assert.deepEqual(signalled, []);
});

test("killByPort stops the real listener and spares a connected client", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX only");
  const children: ChildProcess[] = [];
  const run = async (code: string) => {
    const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "inherit"] });
    children.push(child);
    const [line] = await once(child.stdout!, "data");
    return { child, line: String(line).trim() };
  };
  try {
    const server = await run(
      `const s=require("net").createServer(c=>c.on("error",()=>{}));s.listen(0,"127.0.0.1",()=>console.log(s.address().port))`
    );
    const port = Number(server.line);
    const client = await run(
      `const c=require("net").connect(${port},"127.0.0.1",()=>console.log("up"));c.on("error",()=>{});setInterval(()=>{},1e3)`
    );
    assert.ok(net.isIP("127.0.0.1") && port > 0);
    const gone = once(server.child, "exit");
    // The fixture children are reaped by this process, so a finished one is not "running".
    const freed = await killByPort(port);
    const [, signal] = await gone;
    if (signal === null) return t.skip("lsof is not installed here");
    assert.equal(freed, true);
    assert.equal(signal, "SIGTERM");
    assert.equal(client.child.exitCode, null);
    assert.equal(client.child.signalCode, null);
  } finally {
    for (const child of children) child.kill("SIGKILL");
  }
});
