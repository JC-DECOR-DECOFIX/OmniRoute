import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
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

type Listeners = Record<number, string | null>;

/** Fake system commands. `rounds` holds the listeners seen by each successive listing. */
function fakes(platform: string, ...rounds: Listeners[]) {
  const signalled: number[] = [];
  const listings: string[][] = [];
  const names = Object.assign({}, ...rounds) as Listeners;
  return {
    signalled,
    listings,
    deps: {
      platform,
      execFileAsync: async (cmd: string, args: string[]) => {
        if (cmd === "lsof" || cmd === "netstat") {
          const pids = Object.keys(rounds[Math.min(listings.length, rounds.length - 1)]);
          listings.push([cmd, ...args]);
          const rows =
            cmd === "lsof"
              ? pids
              : pids.map((pid) => `  TCP    127.0.0.1:20128    0.0.0.0:0    LISTENING    ${pid}`);
          return { stdout: `${rows.join("\n")}\n`, stderr: "" };
        }
        const name = names[Number(/\d+/.exec(args[1])![0])];
        if (name === null) throw new Error(`${cmd} is not available`);
        return { stdout: cmd === "ps" ? `${name}\n` : `"${name}","1"\r\n`, stderr: "" };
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
  const { deps, listings, signalled } = fakes("darwin", { 1000001: "/usr/local/bin/node" });
  assert.equal(await killByPort(20128, deps), true);
  for (const listing of listings) {
    assert.deepEqual(listing, ["lsof", "-nP", "-t", "-iTCP:20128", "-sTCP:LISTEN"]);
  }
  assert.deepEqual(signalled, [1000001]);
});

const LEFT_ALONE: Array<[string, string | null]> = [
  ["darwin", "/usr/bin/ssh"],
  ["darwin", "ssh: /Users/a/.ssh/mux [mux]"],
  ["linux", "sshd-session"],
  ["linux", null],
  ["win32", "ssh.exe"],
  ["win32", null],
];
for (const [platform, name] of LEFT_ALONE) {
  test(`killByPort leaves ${name ?? "an unidentified listener"} alone on ${platform}`, async () => {
    const { deps, signalled } = fakes(platform, { 1000002: name });
    assert.equal(await killByPort(20128, deps), false, "the port is not free");
    assert.deepEqual(signalled, []);
  });
}

test("killByPort does not signal a PID that stopped listening while it was identified", async () => {
  const { deps, signalled } = fakes("darwin", { 1000003: "node" }, {});
  assert.equal(await killByPort(20128, deps), true);
  assert.deepEqual(signalled, []);
});

function hasLsof() {
  try {
    execFileSync("/bin/sh", ["-c", "command -v lsof && command -v ps"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

test("killByPort stops the real listener and spares a connected client", async (t) => {
  if (process.platform === "win32" || !hasLsof()) return t.skip("needs lsof and ps");
  const children: ChildProcess[] = [];
  const run = async (code: string) => {
    const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "inherit"] });
    children.push(child);
    const [line] = await once(child.stdout!, "data", { signal: AbortSignal.timeout(10_000) });
    return { child, line: String(line).trim() };
  };
  try {
    const server = await run(
      `const s=require("net").createServer(c=>c.on("error",()=>{}));s.listen(0,"127.0.0.1",()=>console.log(s.address().port))`
    );
    const port = Number(server.line);
    assert.ok(port > 0);
    const client = await run(
      `const c=require("net").connect(${port},"127.0.0.1",()=>console.log("up"));c.on("error",()=>{});setInterval(()=>{},1e3)`
    );
    const gone = once(server.child, "exit", { signal: AbortSignal.timeout(10_000) });
    gone.catch(() => {});
    const freed = await killByPort(port, {
      // Never let a mistake here reach a process outside this test.
      processKill: (pid, signal) => {
        assert.ok(
          children.some((child) => child.pid === pid),
          `unexpected PID ${pid}`
        );
        return process.kill(pid, signal);
      },
    });
    assert.equal(freed, true);
    const [, signal] = await gone;
    assert.equal(signal, "SIGTERM");
    assert.equal(client.child.exitCode, null);
    assert.equal(client.child.signalCode, null);
  } finally {
    for (const child of children) child.kill("SIGKILL");
  }
});
