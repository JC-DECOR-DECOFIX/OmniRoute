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
  return {
    commands,
    deps: {
      platform: "darwin",
      execFileAsync: async (cmd: string) => {
        commands.push(cmd);
        return { stdout: "", stderr: "" };
      },
      processKill: () => assert.fail("no process may be signalled"),
    },
  };
}

test("stop returns 0 when no server is running (no PID file)", async () => {
  await withEnv(async () => {
    const { runStopCommand } = await import("../../bin/cli/commands/stop.mjs");
    const { commands, deps } = isolated();
    assert.equal(await runStopCommand({}, deps), 0);
    assert.deepEqual(commands, ["lsof"]);
  });
});

test("stop returns 0 when PID file exists but process is gone", async () => {
  await withEnv(async (dataDir) => {
    fs.mkdirSync(path.join(dataDir, "server"));
    fs.writeFileSync(path.join(dataDir, "server", ".pid"), "999999999", "utf8");

    const { runStopCommand } = await import("../../bin/cli/commands/stop.mjs");
    const { commands, deps } = isolated();
    assert.equal(await runStopCommand({}, deps), 0);
    assert.deepEqual(commands, [], "a stale PID file must not lead to the port fallback");
  });
});

test("stop fails, and says so, when the port stays held by a tunnel", async () => {
  await withEnv(async () => {
    const { runStopCommand } = await import("../../bin/cli/commands/stop.mjs");
    const { deps } = isolated();
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (message: string) => errors.push(message);
    try {
      const code = await runStopCommand(
        { port: 20999 },
        {
          ...deps,
          execFileAsync: async (cmd: string) => ({
            stdout: cmd === "lsof" ? "1000002\n" : "/usr/bin/ssh\n",
            stderr: "",
          }),
        }
      );
      assert.equal(code, 1);
    } finally {
      console.error = originalError;
    }
    assert.equal(errors.length, 1);
    assert.match(errors[0], /20999/);
  });
});
