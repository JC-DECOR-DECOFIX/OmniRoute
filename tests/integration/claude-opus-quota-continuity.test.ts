/**
 * Owner's rule of 2026-12-22: when an account runs out of quota, the mission stays on Claude Code and
 * Opus 5.6 and moves to the next authorized subscription. Fable and Codex never take over by
 * themselves; with no Opus account left the gateway says when one returns, and the mission resumes.
 *
 * The key also holds the Codex grant and the terminal hop is off, as in the JC installation.
 */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { NextRequest } from "next/server";
import { createChatPipelineHarness } from "./_chatPipelineHarness.ts";

const OPUS = "claude-opus-5-6";
const PREVIOUS_OPUS = "claude-opus-5-5";
process.env.OMNIROUTE_CLAUDE_ACCOUNT_CONTINUITY_ONLY = "true";
const h = await createChatPipelineHarness("claude-opus-quota-continuity");
const { updateApiKeyPermissions } = await import("../../src/lib/db/apiKeys.ts");
const { replaceSyncedAvailableModelsForConnection } = await import("../../src/lib/db/models.ts");
const { getProviderConnectionById, updateProviderConnection } =
  await import("../../src/lib/db/providers.ts");
const { clearAllModelLockouts } = await import("../../open-sse/services/accountFallback.ts");
const { runAuthzPipeline } = await import("../../src/server/authz/pipeline.ts");

test.beforeEach(async () => {
  await h.resetStorage();
  process.env.OMNIROUTE_CLAUDE_TERMINAL_FALLBACK = "off";
  delete process.env.OMNIROUTE_CLAUDE_MODEL_FALLBACK_CHAIN;
});
test.after(() => h.cleanup());

async function pool() {
  const claude = [];
  for (const account of ["A", "B", "C"]) {
    const connection = await h.seedConnection("claude", {
      name: `opus-${account}`,
      apiKey: account,
      priority: claude.length + 1,
    });
    // Subscriptions, as in production: OAuth tokens and no API key.
    await updateProviderConnection(connection.id, {
      authType: "oauth",
      apiKey: null,
      accessToken: account,
      expiresAt: "2099-01-01T00:00:00Z",
    });
    claude.push(connection);
  }
  const codex = await h.seedConnection("codex", { apiKey: "synthetic-codex" });
  await replaceSyncedAvailableModelsForConnection("codex", codex.id, [
    {
      id: "gpt-6.2-sol",
      name: "GPT-6.2 Sol",
      source: "imported",
      supportedEndpoints: ["responses"],
      inputTokenLimit: 500000,
    },
  ]);
  const key = await h.seedApiKey({
    allowedModels: ["claude/*", "cc/*", "codex/gpt-6.2-sol"],
    allowedConnections: [...claude.map(({ id }) => id), codex.id],
  });
  await updateApiKeyPermissions(key.id, { modelAccessMode: "restricted" });
  h.BaseExecutor.RETRY_CONFIG.delayMs = 5;
  return { claude, key };
}

type Block = Record<string, unknown>;
type Upstream = { account: string; model: string; body: Record<string, unknown> };

function answer({ model, body }: Upstream, block: Block): Response {
  const stop = block.type === "tool_use" ? "tool_use" : "end_turn";
  const message = { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model };
  if (body.stream !== true) {
    return Response.json({
      ...message,
      content: [block],
      stop_reason: stop,
      usage: { input_tokens: 10, output_tokens: 3 },
    });
  }
  const tool = block.type === "tool_use";
  const entries: Block[] = [
    {
      type: "message_start",
      message: { ...message, content: [], usage: { input_tokens: 10, output_tokens: 0 } },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: tool ? { ...block, input: {} } : { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: tool
        ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
        : { type: "text_delta", text: block.text },
    },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
  return new Response(
    entries.map((entry) => `event: ${entry.type}\ndata: ${JSON.stringify(entry)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } }
  );
}

const text = (value: string): Block => ({ type: "text", text: value });

const RETRY_AFTER_SECONDS = 7200;
const MODEL_LIMIT = "This request would exceed your account's rate limit. Please try again later.";
const SUBSCRIPTION_LIMIT = "You've hit your weekly usage limit.";

/** Only the clock moves: the locks written by the 429s are never cleared by hand. */
function simulatedClock(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-22T13:00:00Z") });
  t.after(() => clearAllModelLockouts());
}

/** Upstream double: accounts in `exhausted` refuse with the subscription's own 429 and deadline. */
function mockUpstream(
  exhausted: Set<string>,
  respond: (request: Upstream) => Block,
  message = MODEL_LIMIT
) {
  const calls: (Upstream & { status: number })[] = [];
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /^https:\/\/(?:api\.anthropic\.com|chatgpt\.com)\//);
    const headers = h.toPlainHeaders(init?.headers);
    const body = JSON.parse(String(init?.body));
    const account = String(url).includes("chatgpt.com")
      ? "Codex"
      : String(headers.authorization).replace(/^Bearer /i, "");
    const request = { account, model: String(body.model), body };
    const status = exhausted.has(account) ? 429 : 200;
    calls.push({ ...request, status });
    if (status === 200) return answer(request, respond(request));
    return Response.json(
      {
        type: "error",
        error: {
          type: "rate_limit_error",
          message,
        },
      },
      { status, headers: { "retry-after": String(RETRY_AFTER_SECONDS) } }
    );
  };
  return calls;
}

async function send(key: string, model: string, messages: Block[]) {
  const body = { model: `claude/${model}`, max_tokens: 100, messages };
  const fixture = h.buildRequest({
    url: "http://localhost/v1/messages",
    authKey: key,
    body,
    headers: { "anthropic-version": "2023-06-01" },
  });
  return h.handleChat(
    new NextRequest(fixture.url, {
      method: "POST",
      body: JSON.stringify(body),
      headers: fixture.headers,
    })
  );
}

/** Steps by account; the executor's own quick retries of one 429 on the same account count once. */
const trail = (calls: { account: string; model: string; status: number }[]) =>
  calls
    .map(({ account, model, status }) => `${account} ${model} ${status}`)
    .filter((step, index, steps) => step.endsWith(" 200") || step !== steps[index - 1]);
const question = { role: "user", content: "continue the mission" };

for (const model of [OPUS, PREVIOUS_OPUS]) {
  test(`quota exhausted: ${model} moves to the next subscription and keeps its model`, async (t) => {
    simulatedClock(t);
    const { key } = await pool();
    const calls = mockUpstream(new Set(["A"]), () => text("done"));
    const response = await send(key.key, model, [question]);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /done/);
    assert.deepEqual(trail(calls), [`A ${model} 429`, `B ${model} 200`]);
    assert.deepEqual(calls.at(-1)?.body.messages, calls[0].body.messages);
  });
}

test("whole subscription exhausted: the account leaves for every model and Opus 5.6 goes on", async (t) => {
  simulatedClock(t);
  const { claude, key } = await pool();
  const exhausted = new Set(["A"]);
  const calls = mockUpstream(exhausted, () => text("done"), SUBSCRIPTION_LIMIT);
  assert.equal((await send(key.key, OPUS, [question])).status, 200);
  assert.deepEqual(trail(calls), [`A ${OPUS} 429`, `B ${OPUS} 200`]);
  const account = await getProviderConnectionById(claude[0].id);
  assert.equal(account?.testStatus, "unavailable");
  assert.ok(Date.parse(String(account?.rateLimitedUntil)) > Date.now());

  exhausted.add("B").add("C");
  const response = await send(key.key, OPUS, [question]);
  assert.equal(response.status, 429);
  assert.equal((await response.json()).continuity.model_fallback, undefined);
  assert.deepEqual([...new Set(calls.map(({ model }) => model))], [OPUS]);
  assert.ok(calls.every(({ account: name }) => name !== "Codex"));
});

test("quota exhausted everywhere: Opus 5.6 waits, says when, and never becomes Fable or Codex", async (t) => {
  simulatedClock(t);
  const { key } = await pool();
  const exhausted = new Set(["A", "B", "C"]);
  const calls = mockUpstream(exhausted, () => text("done"));
  const response = await send(key.key, OPUS, [question]);
  assert.equal(response.status, 429);
  assert.equal(Number(response.headers.get("retry-after")), RETRY_AFTER_SECONDS);
  const { continuity } = await response.json();
  assert.equal(continuity.requested_model, OPUS);
  assert.equal(continuity.pool_rate_limited, true);
  const eligibleAt = Date.parse(continuity.pool_eligible_at);
  assert.equal(eligibleAt, Date.now() + RETRY_AFTER_SECONDS * 1000);
  assert.equal(continuity.model_fallback, undefined);
  assert.deepEqual(trail(calls), [`A ${OPUS} 429`, `B ${OPUS} 429`, `C ${OPUS} 429`]);

  exhausted.clear();
  const sent = calls.length;
  t.mock.timers.setTime(eligibleAt - 60_000);
  assert.equal((await send(key.key, OPUS, [question])).status, 429);
  assert.equal(calls.length, sent, "no account may be tried before the announced deadline");
  t.mock.timers.setTime(eligibleAt + 1000);
  assert.equal((await send(key.key, OPUS, [question])).status, 200);
  assert.equal(trail(calls).at(-1), `A ${OPUS} 200`);
});

type Refusal = { status: number; continuity?: Record<string, unknown> };

async function serveGateway() {
  const refusals: Refusal[] = [];
  const { POST } = await import("../../src/app/api/v1/messages/route.ts");
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    if (req.method !== "POST" || pathname !== "/v1/messages") {
      res.writeHead(404).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(name, value);
      }
      const request = new NextRequest(`http://localhost${req.url}`, {
        method: "POST",
        headers,
        body: Buffer.concat(chunks),
      });
      const auth = await runAuthzPipeline(request, { enforce: true });
      const response =
        auth && !auth.headers.get("x-middleware-next") ? auth : await POST(request, {});
      if (!response.ok) {
        const { continuity } = await response.clone().json();
        refusals.push({ status: response.status, continuity });
      }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) Readable.fromWeb(response.body as never).pipe(res);
      else res.end();
    } catch {
      refusals.push({ status: 500 });
      res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    url: `http://127.0.0.1:${address.port}`,
    refusals,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const claudeBinary = process.env.OMNIROUTE_TEST_CLAUDE_BINARY;
test(
  "Claude Code: one mission crosses an exhausted account, waits out an empty pool and resumes",
  { skip: !claudeBinary },
  async (t) => {
    simulatedClock(t);
    const { key } = await pool();
    const marker = `${process.env.DATA_DIR}/mission-checkpoint.txt`;
    writeFileSync(marker, "CHECKPOINT_7341");
    // The tool leaves one line per real execution, whatever the conversation says.
    const ledger = `${process.env.DATA_DIR}/mission-ledger.txt`;
    // Fixed relative names: the CLI runs in DATA_DIR and no path enters the shell command.
    const command = "cat mission-checkpoint.txt && echo ran >> mission-ledger.txt";
    const exhausted = new Set<string>();
    const calls = mockUpstream(exhausted, ({ body }) => {
      const history = JSON.stringify(body.messages);
      if (history.includes("STEP_THREE")) return text("mission finished");
      if (history.includes("STEP_TWO")) return text("second step done");
      if (history.includes("CHECKPOINT_7341")) return text("first step done");
      // The subscription runs out right after asking for the tool: its result needs account B.
      exhausted.add("A");
      return { type: "tool_use", id: "toolu_mission", name: "Bash", input: { command } };
    });
    const gateway = await serveGateway();
    const session = randomUUID();
    const run = async (prompt: string, ...flags: string[]) => {
      const args = ["-p", prompt, "--model", `claude/${OPUS}`, "--tools", "Bash"];
      args.push("--allowedTools", "Bash", "--setting-sources", "", "--strict-mcp-config");
      args.push("--settings", '{"disableAllHooks":true}', "--output-format", "json", ...flags);
      const outcome = await promisify(execFile)(claudeBinary!, args, {
        cwd: process.env.DATA_DIR,
        timeout: 60000,
        env: {
          PATH: process.env.PATH,
          TMPDIR: process.env.TMPDIR,
          CLAUDE_CONFIG_DIR: `${process.env.DATA_DIR}/cli-config`,
          CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
          CLAUDE_CODE_MAX_RETRIES: "0",
          ANTHROPIC_BASE_URL: gateway.url,
          ANTHROPIC_AUTH_TOKEN: key.key,
          HTTPS_PROXY: "http://127.0.0.1:1",
          HTTP_PROXY: "http://127.0.0.1:1",
          NO_PROXY: "127.0.0.1,localhost",
        },
      }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
      return JSON.parse(outcome.stdout) as {
        is_error: boolean;
        result: string;
        session_id: string;
      };
    };
    try {
      const first = await run("STEP_ONE: read the checkpoint file.", "--session-id", session);
      assert.equal(first.is_error, false, first.result);
      assert.match(first.result, /first step done/);
      assert.deepEqual(trail(calls), [`A ${OPUS} 200`, `A ${OPUS} 429`, `B ${OPUS} 200`]);

      exhausted.add("B").add("C");
      const blocked = await run("STEP_TWO: go on.", "--resume", session);
      assert.equal(blocked.is_error, true);
      assert.equal(blocked.session_id, session);
      assert.deepEqual(trail(calls).slice(3), [`B ${OPUS} 429`, `C ${OPUS} 429`]);
      assert.ok(gateway.refusals.length > 0);
      for (const { status, continuity } of gateway.refusals) {
        assert.equal(status, 429);
        assert.equal(continuity?.requested_model, OPUS);
        assert.equal(continuity?.pool_rate_limited, true);
        assert.equal(continuity?.model_fallback, undefined);
      }

      exhausted.clear();
      const eligibleAt = Date.parse(String(gateway.refusals.at(-1)?.continuity?.pool_eligible_at));
      assert.equal(eligibleAt, Date.now() + RETRY_AFTER_SECONDS * 1000);
      t.mock.timers.setTime(eligibleAt + 1000);
      const refused = gateway.refusals.length;
      const resumed = await run("STEP_THREE: finish.", "--resume", session);
      assert.equal(resumed.is_error, false, resumed.result);
      assert.equal(resumed.session_id, session);
      assert.match(resumed.result, /mission finished/);
      assert.equal(gateway.refusals.length, refused);

      const history = JSON.stringify(calls.at(-1)?.body.messages);
      for (const step of ["STEP_ONE", "CHECKPOINT_7341", "first step done", "STEP_TWO"]) {
        assert.ok(history.includes(step), `${step} missing from the resumed conversation`);
      }
      assert.equal(history.split('"type":"tool_result"').length - 1, 1);
      assert.equal(readFileSync(ledger, "utf8"), "ran\n", "the completed tool must not run again");
      assert.deepEqual([...new Set(calls.map(({ model }) => model))], [OPUS]);
    } finally {
      await gateway.close();
    }
  }
);
