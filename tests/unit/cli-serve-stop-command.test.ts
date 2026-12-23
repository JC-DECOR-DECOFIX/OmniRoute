import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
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
 * Without a PID file, stop falls back to the port. The default one may belong to a live OmniRoute
 * or to a tunnel to it, so a test must never let the fallback reach it.
 */
async function unusedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("stop returns 0 when no server is running (no PID file)", async () => {
  const port = await unusedPort();
  await withEnv(async () => {
    const { runStopCommand } = await import("../../bin/cli/commands/stop.mjs");
    const result = await runStopCommand({ port });
    assert.equal(result, 0);
  });
});

test("stop returns 0 when PID file exists but process is gone", async (t) => {
  await withEnv(async (dataDir) => {
    const pidPath = path.join(dataDir, "server.pid");
    fs.writeFileSync(pidPath, "999999999", "utf8");

    const { runStopCommand } = await import("../../bin/cli/commands/stop.mjs");
    const result = await runStopCommand({});
    assert.equal(result, 0);
  });
});
