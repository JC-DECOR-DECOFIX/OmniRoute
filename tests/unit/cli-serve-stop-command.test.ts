import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ORIGINAL_DATA_DIR = process.env.DATA_DIR;
const ORIGINAL_FETCH = globalThis.fetch;

function createTempDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-cli-stop-"));
}

async function withEnv(fn: (dataDir: string) => Promise<void>) {
  const dataDir = createTempDataDir();
  process.env.DATA_DIR = dataDir;
  globalThis.fetch = (async () => {
    throw new Error("server offline");
  }) as typeof fetch;

  const originalLog = console.log;
  console.log = () => {};

  try {
    await fn(dataDir);
  } finally {
    console.log = originalLog;
    globalThis.fetch = ORIGINAL_FETCH;
    fs.rmSync(dataDir, { recursive: true, force: true });

    if (ORIGINAL_DATA_DIR === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = ORIGINAL_DATA_DIR;
  }
}

/**
 * Without a PID file, stop falls back to the port, which may belong to a live OmniRoute or to a
 * tunnel to it. These tests replace the system commands and signals, so nothing real is reached.
 */
function isolated() {
  const commands: string[] = [];
  const signals: number[] = [];
  return {
    commands,
    signals,
    deps: {
      platform: "darwin",
      execFileAsync: async (cmd: string) => {
        commands.push(cmd);
        // What execFile does when lsof finds no listener.
        throw Object.assign(new Error("Command failed: lsof"), { code: 1, stdout: "", stderr: "" });
      },
      processKill: (pid: number) => signals.push(pid),
    },
  };
}

test("stop returns 0 when no server is running (no PID file)", async () => {
  await withEnv(async () => {
    const { runStopCommand } = await import("../../bin/cli/commands/stop.mjs");
    const { commands, signals, deps } = isolated();
    assert.equal(await runStopCommand({}, deps), 0);
    assert.deepEqual(commands, ["lsof"]);
    assert.deepEqual(signals, []);
  });
});

test("stop returns 0 when PID file exists but process is gone", async () => {
  await withEnv(async (dataDir) => {
    fs.mkdirSync(path.join(dataDir, "server"));
    fs.writeFileSync(path.join(dataDir, "server", ".pid"), "999999999", "utf8");

    const { runStopCommand } = await import("../../bin/cli/commands/stop.mjs");
    const { commands, signals, deps } = isolated();
    assert.equal(await runStopCommand({}, deps), 0);
    assert.deepEqual(commands, [], "a stale PID file must not lead to the port fallback");
    assert.deepEqual(signals, []);
  });
});
