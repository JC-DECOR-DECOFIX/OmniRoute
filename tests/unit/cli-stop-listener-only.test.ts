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
    isPortListening?: (port: number) => Promise<boolean>;
    sleep?: (ms: number) => Promise<void>;
  }
) => Promise<boolean>;

const { killByPort } = (await import("../../bin/cli/commands/stop.mjs")) as unknown as {
  killByPort: KillByPort;
};

type Listeners = Record<number, string | null>;
type Signal = [pid: number, signal: string | number];

/**
 * Fake system commands. `listeners(signals)` is what holds the port given the signals sent so far:
 * PID to process name, null for a name that cannot be read, or an error for a failed listing.
 */
function fakes(platform: string, listeners: (signals: Signal[]) => Listeners | Error) {
  const signals: Signal[] = [];
  const listings: string[][] = [];
  return {
    signals,
    listings,
    deps: {
      platform,
      execFileAsync: async (cmd: string, args: string[]) => {
        const now = listeners(signals);
        if (cmd === "lsof" || cmd === "netstat") {
          listings.push([cmd, ...args]);
          if (now instanceof Error) throw now;
          const rows = Object.keys(now).map((pid) =>
            cmd === "lsof" ? pid : `  TCP    127.0.0.1:20128    0.0.0.0:0    LISTENING    ${pid}`
          );
          return { stdout: `${rows.join("\n")}\n`, stderr: "" };
        }
        const name = now instanceof Error ? null : now[Number(/\d+/.exec(args[1])![0])];
        if (!name) throw new Error(`${cmd} cannot tell`);
        return { stdout: cmd === "ps" ? `${name}\n` : `"${name}","1"\r\n`, stderr: "" };
      },
      processKill: (pid: number, signal: string | number) => {
        signals.push([pid, signal]);
        return true;
      },
      sleep: async () => {},
      isPortListening: async () => assert.fail("only needed when listeners cannot be listed"),
    },
  };
}

test("killByPort asks lsof for listeners only", async () => {
  const { deps, listings } = fakes("darwin", (sent) => (sent.length ? {} : { 1000001: "node" }));
  assert.equal(await killByPort(20128, deps), true);
  for (const listing of listings) {
    assert.deepEqual(listing, ["lsof", "-nP", "-t", "-iTCP:20128", "-sTCP:LISTEN"]);
  }
});

for (const [platform, name] of [
  ["darwin", "/usr/local/bin/node"],
  ["darwin", "/Applications/OmniRoute.app/Contents/MacOS/OmniRoute"],
  ["linux", "MainThread"],
  ["linux", "next-server (v1"],
  ["win32", "node.exe"],
]) {
  test(`killByPort stops ${name} on ${platform}`, async () => {
    const { deps, signals } = fakes(platform, (sent) => (sent.length ? {} : { 1000001: name }));
    assert.equal(await killByPort(20128, deps), true);
    assert.deepEqual(signals, [[1000001, "SIGTERM"]]);
  });
}

const LEFT_ALONE: Array<[string, string | null]> = [
  ["darwin", "/usr/bin/ssh"],
  ["darwin", "/opt/node/bin/ssh"],
  ["darwin", "ssh: /Users/a/node [mux]"],
  ["linux", "sshd-session"],
  ["linux", null],
  ["win32", "ssh.exe"],
  ["win32", "plink.exe"],
  ["win32", null],
];
for (const [platform, name] of LEFT_ALONE) {
  test(`killByPort leaves ${name ?? "an unidentified listener"} alone on ${platform}`, async () => {
    const { deps, signals } = fakes(platform, () => ({ 1000002: name }));
    assert.equal(await killByPort(20128, deps), false, "the port is not free");
    assert.deepEqual(signals, []);
  });
}

test("killByPort sends SIGKILL to a server that ignores SIGTERM", async () => {
  const { deps, signals } = fakes("darwin", (sent) => (sent.length > 1 ? {} : { 1000003: "node" }));
  assert.equal(await killByPort(20128, deps), true);
  assert.deepEqual(signals, [
    [1000003, "SIGTERM"],
    [1000003, "SIGKILL"],
  ]);
});

test("killByPort does not SIGKILL a tunnel that took over the PID or the port", async () => {
  for (const pid of [1000004, 1000005]) {
    const { deps, signals } = fakes("darwin", (sent) =>
      sent.length ? { [pid]: "ssh" } : { 1000004: "node" }
    );
    assert.equal(await killByPort(20128, deps), false, "the port is held again");
    assert.deepEqual(signals, [[1000004, "SIGTERM"]]);
  }
});

test("killByPort checks the port itself when listeners cannot be listed", async () => {
  const missing = Object.assign(new Error("spawn lsof ENOENT"), { code: "ENOENT" });
  for (const open of [true, false]) {
    const before = fakes("linux", () => missing);
    const after = fakes("linux", (sent) => (sent.length ? missing : { 1000006: "node" }));
    for (const { deps } of [before, after]) {
      assert.equal(await killByPort(20128, { ...deps, isPortListening: async () => open }), !open);
    }
  }
});

test("killByPort reads an lsof that matches nothing as a free port", async () => {
  const none = Object.assign(new Error("Command failed: lsof"), { code: 1, stdout: "" });
  assert.equal(await killByPort(20128, fakes("linux", () => none).deps), true);
});

test("restart starts a server only when stop succeeded", async () => {
  const { runRestartCommand } = await import("../../bin/cli/commands/restart.mjs");
  for (const code of [0, 1]) {
    let served = 0;
    const result = await runRestartCommand(
      {},
      { runStop: async () => code, runServe: async () => served++, sleep: async () => {} }
    );
    assert.equal(result, code);
    assert.equal(served, code === 0 ? 1 : 0);
  }
});

function hasLsof() {
  try {
    execFileSync("/bin/sh", ["-c", "command -v lsof && command -v ps"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

test(
  "killByPort stops the real listener and spares a connected client",
  { timeout: 60_000 },
  async (t) => {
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
  }
);
