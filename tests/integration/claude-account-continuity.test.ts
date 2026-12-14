import test from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { createChatPipelineHarness } from "./_chatPipelineHarness.ts";
import { registerClaudeModelFallbackCases } from "./_claudeModelFallbackCases.ts";

process.env.OMNIROUTE_CLAUDE_ACCOUNT_CONTINUITY_ONLY = "true";
const h = await createChatPipelineHarness("claude-continuity");
const { runAuthzPipeline } = await import("../../src/server/authz/pipeline.ts");
const {
  CLAUDE_CONTINUITY_SHORT_WAIT_DEFAULT_MS,
  getCooldownAwareRetryDecision,
  resolveClaudeContinuityShortWaitSettings,
} = await import("../../src/sse/services/cooldownAwareRetry.ts");
const model = "claude-3-5-sonnet-20241022";
test.beforeEach(() => h.resetStorage());
test.after(() => h.cleanup());

async function pool() {
  const connections = [];
  for (let n = 1; n <= 3; n++) {
    connections.push(
      await h.seedConnection("claude", {
        name: `account-${n}`,
        apiKey: `synthetic-${n}`,
        priority: n,
      })
    );
  }
  const key = await h.seedApiKey({ allowedConnections: connections.map((c) => c.id) });
  return { connections, key };
}
function body(stream = false) {
  return {
    model: `claude/${model}`,
    max_tokens: 40,
    stream,
    messages: [{ role: "user", content: "continuity" }],
  };
}
function sse(text: string, complete = true, responseModel = model) {
  const events = [
    {
      type: "message_start",
      message: {
        id: "synthetic",
        type: "message",
        role: "assistant",
        model: responseModel,
        content: [],
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  ];
  if (complete)
    events.push(
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" }
    );
  return new Response(
    events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } }
  );
}
async function call(
  key: string,
  requestBody: Record<string, unknown> = body(),
  headers: Record<string, string> = {}
) {
  const request = new NextRequest(
    h.buildRequest({
      url: "http://localhost/v1/messages",
      authKey: key,
      body: requestBody,
      headers,
    })
  );
  const auth = await runAuthzPipeline(request, { enforce: true });
  if (auth && !auth.headers.get("x-middleware-next")) return auth;
  return h.handleChat(request);
}

for (const failures of [1, 2, 3]) {
  test(`automatic pool: ${failures} unavailable account(s)`, async () => {
    const { key } = await pool();
    const attempts: string[] = [];
    globalThis.fetch = async (_url, init) => {
      const account = h.toPlainHeaders(init?.headers)["x-api-key"];
      attempts.push(account);
      assert.equal(JSON.parse(String(init?.body)).model, model);
      return attempts.length <= failures
        ? new Response(
            JSON.stringify({
              error: { type: "authentication_error", message: "synthetic invalid credentials" },
            }),
            { status: 401 }
          )
        : h.buildClaudeResponse("valid next account", model);
    };
    const response = await call(key.key);
    const responseText = await response.text();
    assert.equal(response.status, failures < 3 ? 200 : 502);
    if (failures === 3) {
      const error = JSON.parse(responseText);
      assert.equal(response.headers.get("x-should-retry"), "false");
      assert.equal(error.error.code, "upstream_accounts_unavailable");
      assert.equal(error.continuity.upstream_status, 401);
      assert.match(error.error.message, /Claude upstream accounts unavailable/);
      assert.equal(error.continuity.attempts, 3);
      assert.match(error.continuity.recovery, /Re-authenticate/);
      assert.ok(
        error.continuity.attempted_connections.every((id: string) => /^[a-f0-9]{8}\.\.\.$/.test(id))
      );
    }
    assert.deepEqual(
      attempts,
      ["synthetic-1", "synthetic-2", "synthetic-3"].slice(0, Math.min(failures + 1, 3))
    );
  });
}

test("explicit fixed account in cooldown cannot silently use its sibling", async () => {
  const { key, connections } = await pool();
  const db = await import("../../src/lib/db/providers.ts");
  await db.updateProviderConnection(connections[0].id, {
    rateLimitedUntil: new Date(Date.now() + 3600000).toISOString(),
  });
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    return h.buildClaudeResponse("wrong account");
  };
  const response = await call(key.key, body(), { "x-omniroute-connection": connections[0].id });
  await response.text();
  assert.notEqual(response.status, 200);
  assert.equal(attempts, 0);
});

test("before useful stream output AUTO fails over A to B", async () => {
  const { key } = await pool();
  const attempts: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const account = h.toPlainHeaders(init?.headers)["x-api-key"];
    attempts.push(account);
    return account === "synthetic-1"
      ? new Response("", { headers: { "content-type": "text/event-stream" } })
      : sse("valid B");
  };
  const response = await call(key.key, body(true));
  const text = await response.text();
  assert.equal(response.status, 200);
  assert.deepEqual(attempts, ["synthetic-1", "synthetic-2"]);
  assert.match(text, /valid B/);
});

test("after partial output signals recovery without dispatching B or synthesizing success", async () => {
  const { key } = await pool();
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    return sse("partial A", false);
  };
  const response = await call(key.key, body(true));
  const text = await response.text();
  assert.equal(attempts, 1);
  assert.match(text, /partial A/);
  assert.match(text, /event: error/);
  assert.match(text, /upstream_interrupted_error/);
  assert.match(text, /Resume explicitly from the preserved conversation context/);
  assert.equal(response.headers.get("x-should-retry"), "false");
  assert.doesNotMatch(text, /"stop_reason":"max_tokens"/);
  assert.ok(text.indexOf("event: error") < text.indexOf("event: message_stop"));
});

for (const continuity of [true, false]) {
  test(`upstream SSE error after useful output preserves cause and explicit recovery=${continuity}`, async () => {
    const { key } = await pool();
    process.env.OMNIROUTE_CLAUDE_ACCOUNT_CONTINUITY_ONLY = String(continuity);
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      const source =
        (await sse("partial A", false).text()) +
        'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"synthetic upstream stream failure"}}\n\n' +
        'event: message_stop\ndata: {"type":"message_stop"}\n\n';
      const bytes = new TextEncoder().encode(source);
      return new Response(
        new ReadableStream({
          start(controller) {
            for (let i = 0; i < bytes.length; i += 13) controller.enqueue(bytes.slice(i, i + 13));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } }
      );
    };
    try {
      const response = await call(key.key, body(true));
      const text = await response.text();
      assert.equal(attempts, 1);
      assert.match(text, /partial A/);
      assert.match(text, /synthetic upstream stream failure/);
      if (continuity) {
        assert.match(text, /upstream_interrupted_error/);
        assert.match(text, /Resume explicitly from the preserved conversation context/);
        assert.equal(response.headers.get("x-should-retry"), "false");
      } else {
        assert.match(text, /api_error/);
        assert.doesNotMatch(text, /upstream_interrupted_error/);
      }
    } finally {
      process.env.OMNIROUTE_CLAUDE_ACCOUNT_CONTINUITY_ONLY = "true";
    }
  });
}

test("invalid gateway credentials do not reach any upstream account", async () => {
  await pool();
  process.env.REQUIRE_API_KEY = "true";
  await h.settingsDb.updateSettings({ requireApiKey: true });
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    throw new Error("must not dispatch");
  };
  const response = await call("sk-invalidsynthetic");
  await response.text();
  assert.equal(response.status, 401);
  assert.notEqual(response.headers.get("x-omniroute-continuity-status"), "accounts-unavailable");
  assert.equal(attempts, 0);
  process.env.REQUIRE_API_KEY = "false";
});

test("tool_use and tool_result survive failover without executing a tool", async () => {
  const { key } = await pool();
  const requestBody = {
    ...body(),
    tools: [
      {
        name: "lookup",
        description: "Read a value",
        input_schema: { type: "object", properties: {} },
      },
    ],
    messages: [
      { role: "user", content: "lookup" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_prior", name: "lookup", input: {} }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_prior", content: "already executed" }],
      },
    ],
  };
  let attempts = 0;
  globalThis.fetch = async (_url, init) => {
    const upstream = JSON.parse(String(init?.body));
    assert.deepEqual(upstream.messages, requestBody.messages);
    assert.deepEqual(
      upstream.tools,
      requestBody.tools.map((tool) => ({ ...tool, type: "custom" }))
    );
    attempts++;
    if (attempts === 1)
      return new Response(JSON.stringify({ error: { message: "account unavailable" } }), {
        status: 401,
      });
    return new Response(
      JSON.stringify({
        id: "tool-response",
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "tool_use", id: "toolu_next", name: "lookup", input: {} }],
        stop_reason: "tool_use",
        usage: { input_tokens: 1, output_tokens: 1 },
      })
    );
  };
  const response = await call(key.key, requestBody);
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(attempts, 2);
  assert.equal(result.content[0].id, "toolu_next");
  assert.equal(result.stop_reason, "tool_use");
});

test("cache breakpoints reach the next account exactly as they reached the first", async () => {
  const { key } = await pool();
  const marker = { type: "ephemeral" };
  // Two cached system blocks and a marked mid-conversation system note: the gateway
  // lifts the note into `system` and re-anchors its breakpoint on the preceding turn.
  const requestBody = {
    ...body(),
    system: [
      { type: "text", text: "base prompt", cache_control: marker },
      { type: "text", text: "project prompt", cache_control: marker },
    ],
    messages: [
      { role: "user", content: [{ type: "text", text: "turn 1" }] },
      { role: "assistant", content: [{ type: "text", text: "reply 1" }] },
      {
        role: "system",
        content: [{ type: "text", text: "mid-conversation note", cache_control: marker }],
      },
      { role: "user", content: [{ type: "text", text: "turn 2" }] },
    ],
  };
  const marked = (blocks: unknown) =>
    Array.isArray(blocks) ? blocks.filter((block) => block?.cache_control != null).length : 0;
  const sent: Array<{ breakpoints: number; messages: unknown; system: unknown }> = [];
  globalThis.fetch = async (_url, init) => {
    const upstream = JSON.parse(String(init?.body));
    const breakpoints =
      marked(upstream.system) +
      upstream.messages.reduce(
        (count: number, message: { content?: unknown }) => count + marked(message.content),
        0
      );
    sent.push({ breakpoints, messages: upstream.messages, system: upstream.system });
    // Anthropic rejects a fifth breakpoint; the first account is simply unavailable.
    if (breakpoints > 4)
      return new Response(
        JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: `A maximum of 4 blocks with cache_control may be provided. Found ${breakpoints}.`,
          },
        }),
        { status: 400 }
      );
    if (sent.length === 1)
      return new Response(JSON.stringify({ error: { message: "account unavailable" } }), {
        status: 401,
      });
    return h.buildClaudeResponse("valid B", model);
  };
  const response = await call(key.key, requestBody);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.match(text, /valid B/);
  assert.equal(sent.length, 2);
  assert.ok(sent[0].breakpoints <= 4);
  assert.deepEqual(sent[1], sent[0]);
});

test("temporary cooldown recovers eligibility after expiry and a successful request", async () => {
  const { key, connections } = await pool();
  const db = await import("../../src/lib/db/providers.ts");
  await db.updateProviderConnection(connections[0].id, {
    rateLimitedUntil: new Date(Date.now() + 3600000).toISOString(),
  });
  const attempts: string[] = [];
  globalThis.fetch = async (_url, init) => {
    attempts.push(h.toPlainHeaders(init?.headers)["x-api-key"]);
    return h.buildClaudeResponse("ok", model);
  };
  await (await call(key.key)).text();
  await db.updateProviderConnection(connections[0].id, {
    rateLimitedUntil: new Date(Date.now() - 1000).toISOString(),
  });
  await (
    await call(key.key, {
      ...body(),
      messages: [{ role: "user", content: "new recovered request" }],
    })
  ).text();
  assert.deepEqual(attempts, ["synthetic-2", "synthetic-1"]);
});

test("an unauthorized healthy sibling is excluded from the pool", async () => {
  const { connections } = await pool();
  const key = await h.seedApiKey({ name: "only-A", allowedConnections: [connections[0].id] });
  const attempts: string[] = [];
  globalThis.fetch = async (_url, init) => {
    attempts.push(h.toPlainHeaders(init?.headers)["x-api-key"]);
    return new Response(JSON.stringify({ error: { message: "invalid account" } }), { status: 401 });
  };
  await (await call(key.key)).text();
  assert.deepEqual(attempts, ["synthetic-1"]);
});

test("billing failure stays within Claude and preserves the requested model", async () => {
  const { key } = await pool();
  const attempts: string[] = [];
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /anthropic/);
    assert.equal(JSON.parse(String(init?.body)).model, model);
    attempts.push(h.toPlainHeaders(init?.headers)["x-api-key"]);
    return attempts.length === 1
      ? new Response(JSON.stringify({ error: { message: "billing payment required" } }), {
          status: 402,
        })
      : h.buildClaudeResponse("B", model);
  };
  const response = await call(key.key);
  await response.text();
  assert.equal(response.status, 200);
  assert.deepEqual(attempts, ["synthetic-1", "synthetic-2"]);
});

test("a model-unavailable response tries B with the exact model instead of a family downgrade", async () => {
  const { key } = await pool();
  const requested = "claude-sonnet-4-6";
  const attempts: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const upstream = JSON.parse(String(init?.body));
    attempts.push(upstream.model);
    return attempts.length === 1
      ? new Response(
          JSON.stringify({ error: { type: "not_found_error", message: "model not found" } }),
          { status: 404 }
        )
      : h.buildClaudeResponse("B exact model", requested);
  };
  const response = await call(key.key, { ...body(), model: `claude/${requested}` });
  await response.text();
  assert.equal(response.status, 200);
  assert.deepEqual(attempts, [requested, requested]);
});

test("partial tool output is never replayed against another account", async () => {
  const { key } = await pool();
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    const events = [
      {
        type: "message_start",
        message: {
          id: "synthetic-tool",
          type: "message",
          role: "assistant",
          model,
          content: [],
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_partial", name: "lookup", input: {} },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"value":' },
      },
    ];
    return new Response(
      events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } }
    );
  };
  const response = await call(key.key, body(true));
  const text = await response.text();
  assert.equal(attempts, 1);
  assert.match(text, /toolu_partial/);
  assert.match(text, /event: error/);
  assert.doesNotMatch(text, /"stop_reason":"max_tokens"/);
});

for (const first of [
  "lifecycle-only",
  "authentication-error",
  "empty-text-then-authentication-error",
] as const) {
  test(`before useful output ${first} fails over without forwarding A`, async () => {
    const { key } = await pool();
    const attempts: string[] = [];
    globalThis.fetch = async (_url, init) => {
      const account = h.toPlainHeaders(init?.headers)["x-api-key"];
      attempts.push(account);
      if (account !== "synthetic-1") return sse("valid B");
      const event =
        first === "lifecycle-only"
          ? {
              type: "message_start",
              message: {
                id: "not-useful",
                type: "message",
                role: "assistant",
                model,
                content: [],
                usage: { input_tokens: 1, output_tokens: 0 },
              },
            }
          : {
              type: "error",
              error: { type: "authentication_error", message: "synthetic account expired" },
            };
      const emptyText =
        first === "empty-text-then-authentication-error"
          ? 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'
          : "";
      return new Response(`${emptyText}event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    };
    const response = await call(key.key, body(true));
    const text = await response.text();
    assert.equal(response.status, 200);
    assert.deepEqual(attempts, ["synthetic-1", "synthetic-2"]);
    assert.match(text, /valid B/);
    assert.doesNotMatch(text, /not-useful|synthetic account expired/);
  });
}

for (const failure of [
  {
    message: "Your subscription does not include access to this model",
    recovery: /permissions and access to the requested model/,
  },
  {
    message: "Your Claude subscription has expired. Renew your subscription to continue.",
    recovery: /renew the Claude subscription/,
  },
  {
    message: "Permission denied for the requested model",
    recovery: /permissions and access to the requested model/,
  },
  {
    message: "Please contact support about the banned model",
    recovery: /permissions and access to the requested model/,
  },
  {
    message: "Your account is banned",
    recovery: /restriction with Anthropic support/,
  },
  {
    message: "Sua conta foi suspensa",
    recovery: /restriction with Anthropic support/,
  },
]) {
  test(`upstream 403 recovery distinguishes ${failure.message}`, async () => {
    const { key } = await pool();
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ error: { type: "permission_error", message: failure.message } }),
        { status: 403 }
      );
    const response = await call(key.key);
    const error = await response.json();
    assert.equal(response.status, 403);
    assert.match(error.continuity.recovery, failure.recovery);
    assert.doesNotMatch(error.continuity.recovery, /Re-authenticate/);
  });
}

test("temporary pool exhaustion preserves Retry-After and recovery time", async () => {
  const { key, connections } = await pool();
  const db = await import("../../src/lib/db/providers.ts");
  const reset = new Date(Date.now() + 60000).toISOString();
  for (const connection of connections)
    await db.updateProviderConnection(connection.id, {
      rateLimitedUntil: reset,
      errorCode: "429",
      testStatus: "unavailable",
      lastError: "Usage limit reached for your Claude subscription",
    });
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    throw new Error("cooling accounts must not dispatch");
  };
  const response = await call(key.key);
  const error = await response.json();
  assert.equal(response.status, 429);
  assert.equal(attempts, 0);
  assert.ok(Number(response.headers.get("Retry-After")) > 0);
  assert.equal(error.continuity.retry_after_at, reset);
  assert.match(error.continuity.recovery, /Wait for the account usage reset/);
});

async function coolEveryAccount(connections: Array<{ id: string }>, ms: number) {
  const db = await import("../../src/lib/db/providers.ts");
  const until = new Date(Date.now() + ms).toISOString();
  for (const connection of connections)
    await db.updateProviderConnection(connection.id, {
      rateLimitedUntil: until,
      errorCode: "502",
      testStatus: "unavailable",
      lastError: "terminated",
    });
  return until;
}

test("a short local cooldown on every account waits for the earliest account instead of a 429", async () => {
  const { key, connections } = await pool();
  await coolEveryAccount(connections, 1200);
  const attempts: string[] = [];
  globalThis.fetch = async (_url, init) => {
    attempts.push(h.toPlainHeaders(init?.headers)["x-api-key"]);
    return h.buildClaudeResponse("answered after the short wait", model);
  };
  const started = Date.now();
  const response = await call(key.key);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.match(text, /answered after the short wait/);
  assert.equal(attempts.length, 1);
  assert.ok(Date.now() - started >= 900, "the request waited for the cooldown to end");
});

// Production shape (2026-12-14 canary): one account is out until its weekly reset while
// the others only cool down for a few seconds. The pool comes back with the first cooled
// account, not with the exhausted account's reset a day later.
test("an exhausted account does not stop the short wait for the cooled accounts", async () => {
  const { key, connections } = await pool();
  const quotaCache = await import("../../src/domain/quotaCache.ts");
  quotaCache.setQuotaCache(connections[2].id, "claude", {
    "weekly (7d)": {
      remainingPercentage: 0,
      resetAt: new Date(Date.now() + 30 * 3600_000).toISOString(),
    },
  });
  try {
    await coolEveryAccount(connections.slice(0, 2), 1200);
    const attempts: string[] = [];
    globalThis.fetch = async (_url, init) => {
      attempts.push(h.toPlainHeaders(init?.headers)["x-api-key"]);
      return h.buildClaudeResponse("answered after the short wait", model);
    };
    const started = Date.now();
    const response = await call(key.key);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.equal(attempts.length, 1);
    assert.notEqual(attempts[0], "synthetic-3", "the exhausted account is not used");
    assert.ok(Date.now() - started >= 900, "the request waited for the cooldown to end");
  } finally {
    quotaCache.__clearForTests();
  }
});

test("the short wait skips cooled accounts that come back still exhausted", async () => {
  const connections = [];
  for (let n = 1; n <= 4; n++)
    connections.push(
      await h.seedConnection("claude", {
        name: `account-${n}`,
        apiKey: `synthetic-${n}`,
        priority: n,
      })
    );
  const key = await h.seedApiKey({ allowedConnections: connections.map((c) => c.id) });
  const quotaCache = await import("../../src/domain/quotaCache.ts");
  const resetAt = new Date(Date.now() + 30 * 3600_000).toISOString();
  for (const index of [0, 1, 3])
    quotaCache.setQuotaCache(connections[index].id, "claude", {
      "weekly (7d)": { remainingPercentage: 0, resetAt },
    });
  try {
    // Two exhausted accounts return first; without skipping them both waits are spent on
    // them and the usable account at 1.2 s is never reached.
    await coolEveryAccount([connections[0]], 200);
    await coolEveryAccount([connections[1]], 400);
    await coolEveryAccount([connections[2]], 1200);
    const attempts: string[] = [];
    globalThis.fetch = async (_url, init) => {
      attempts.push(h.toPlainHeaders(init?.headers)["x-api-key"]);
      return h.buildClaudeResponse("answered by the usable account", model);
    };
    const response = await call(key.key);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.deepEqual(attempts, ["synthetic-3"]);
  } finally {
    quotaCache.__clearForTests();
  }
});

test("an exhausted pool without a cooled account still answers at once", async () => {
  const { key, connections } = await pool();
  const quotaCache = await import("../../src/domain/quotaCache.ts");
  const resetAt = new Date(Date.now() + 30 * 3600_000).toISOString();
  for (const connection of connections)
    quotaCache.setQuotaCache(connection.id, "claude", {
      "weekly (7d)": { remainingPercentage: 0, resetAt },
    });
  try {
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      throw new Error("exhausted accounts must not dispatch");
    };
    const started = Date.now();
    const response = await call(key.key);
    await response.text();
    assert.equal(response.status, 429);
    assert.equal(attempts, 0);
    assert.ok(Date.now() - started < 900, "a weekly reset is never waited out");
  } finally {
    quotaCache.__clearForTests();
  }
});

test("a cooldown longer than the short-wait limit still answers at once", async () => {
  const { key, connections } = await pool();
  const until = await coolEveryAccount(connections, 25_000);
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    throw new Error("cooling accounts must not dispatch");
  };
  const started = Date.now();
  const response = await call(key.key);
  const error = await response.json();
  assert.equal(response.status, 502);
  assert.equal(attempts, 0);
  assert.ok(Date.now() - started < 5_000, "no wait beyond the short-wait limit");
  assert.equal(error.error.code, "upstream_accounts_unavailable");
  assert.equal(error.continuity.attempts, 0);
  assert.ok(until > new Date().toISOString());
});

test("OMNIROUTE_CLAUDE_CONTINUITY_SHORT_WAIT_MS=0 keeps the immediate answer", async () => {
  const { key, connections } = await pool();
  await coolEveryAccount(connections, 1200);
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    return h.buildClaudeResponse("must not be reached", model);
  };
  process.env.OMNIROUTE_CLAUDE_CONTINUITY_SHORT_WAIT_MS = "0";
  try {
    const started = Date.now();
    const response = await call(key.key);
    await response.text();
    assert.notEqual(response.status, 200);
    assert.equal(attempts, 0);
    assert.ok(Date.now() - started < 900, "the switch turns the wait off");
  } finally {
    delete process.env.OMNIROUTE_CLAUDE_CONTINUITY_SHORT_WAIT_MS;
  }
});

test("after its accounts failed a request is not restarted by the short wait", async () => {
  const { key } = await pool();
  const attempts: string[] = [];
  globalThis.fetch = async (_url, init) => {
    attempts.push(h.toPlainHeaders(init?.headers)["x-api-key"]);
    return new Response(
      JSON.stringify({ error: { type: "api_error", message: "synthetic upstream 502" } }),
      { status: 502 }
    );
  };
  const response = await call(key.key);
  await response.text();
  assert.notEqual(response.status, 200);
  // Every account cools down for a few seconds after its 502; the pool must answer instead
  // of waiting and dispatching the first account again.
  assert.ok(
    attempts.lastIndexOf("synthetic-1") < attempts.indexOf("synthetic-2"),
    `the pool was not restarted: ${attempts.join(",")}`
  );
});

test("a client disconnect during the short wait dispatches nothing", async () => {
  const { key, connections } = await pool();
  await coolEveryAccount(connections, 3000);
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    return h.buildClaudeResponse("must not be reached", model);
  };
  const controller = new AbortController();
  const base = h.buildRequest({
    url: "http://localhost/v1/messages",
    authKey: key.key,
    body: body(),
  });
  // A derived Request follows its parent's signal through a weak link: keep the parent
  // reachable until the end, or garbage collection can drop the abort (flaky in the suite).
  const withSignal = new Request(base, { signal: controller.signal });
  const request = new NextRequest(withSignal);
  const auth = await runAuthzPipeline(request, { enforce: true });
  assert.ok(!auth || auth.headers.get("x-middleware-next"));
  setTimeout(() => controller.abort(), 300);
  const response = await h.handleChat(request);
  await response.text();
  assert.equal(response.status, 499);
  assert.equal(attempts, 0);
  assert.ok(withSignal.signal.aborted && request.signal.aborted);
});

test("existing exhausted-credit state requests account billing recovery rather than OAuth", async () => {
  const { key, connections } = await pool();
  const db = await import("../../src/lib/db/providers.ts");
  for (const connection of connections)
    await db.updateProviderConnection(connection.id, {
      isActive: false,
      testStatus: "credits_exhausted",
    });
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    throw new Error("inactive accounts must not dispatch");
  };
  const response = await call(key.key);
  const error = await response.json();
  assert.equal(response.status, 402);
  assert.equal(attempts, 0);
  assert.match(error.continuity.recovery, /billing and available credits/);
  assert.doesNotMatch(error.continuity.recovery, /Re-authenticate/);
});

test("an account restriction stays terminal and requests provider support", async () => {
  const { key, connections } = await pool();
  const db = await import("../../src/lib/db/providers.ts");
  for (const connection of connections)
    await db.updateProviderConnection(connection.id, { isActive: false, testStatus: "banned" });
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    throw new Error("restricted accounts must not dispatch");
  };
  const response = await call(key.key);
  const error = await response.json();
  assert.equal(response.status, 403);
  assert.equal(attempts, 0);
  assert.match(error.continuity.recovery, /restriction with Anthropic support/);
  assert.doesNotMatch(error.continuity.recovery, /Re-authenticate/);
});

test("native Claude Code model uses the restricted subscription pool without changing the model", async () => {
  const { key } = await pool();
  await h.settingsDb.updateSettings({ preferClaudeCodeForUnprefixedClaudeModels: true });
  await h.apiKeysDb.updateApiKeyPermissions(key.id, {
    modelAccessMode: "restricted",
    allowedModels: ["claude/*"],
  });
  const nativeModel = "claude-haiku-5-5";
  const attempts: string[] = [];
  globalThis.fetch = async (_url, init) => {
    attempts.push(h.toPlainHeaders(init?.headers)["x-api-key"]);
    assert.equal(JSON.parse(String(init?.body)).model, nativeModel);
    return attempts.length === 1
      ? new Response(JSON.stringify({ error: { message: "invalid account credentials" } }), {
          status: 401,
        })
      : h.buildClaudeResponse("native valid B", nativeModel);
  };
  const response = await call(key.key, { ...body(), model: nativeModel });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /native valid B/);
  assert.deepEqual(attempts, ["synthetic-1", "synthetic-2"]);
});

test("native model with all Claude accounts inactive reports recovery even while Codex is active", async () => {
  const { connections, key } = await pool();
  await h.settingsDb.updateSettings({ preferClaudeCodeForUnprefixedClaudeModels: true });
  await h.apiKeysDb.updateApiKeyPermissions(key.id, {
    modelAccessMode: "restricted",
    allowedModels: ["claude/*"],
  });
  const db = await import("../../src/lib/db/providers.ts");
  for (const connection of connections) {
    await db.updateProviderConnection(connection.id, { isActive: false, testStatus: "expired" });
  }
  await h.seedConnection("codex");
  globalThis.fetch = async () => {
    assert.fail("Unavailable subscription accounts must not dispatch another provider");
  };
  const nativeModel = "claude-haiku-5-5";
  const response = await call(key.key, { ...body(), model: nativeModel });
  assert.equal(response.status, 502);
  const error = await response.json();
  assert.equal(error.continuity.requested_model, nativeModel);
  assert.equal(error.continuity.provider, "claude");
  assert.equal(error.continuity.attempts, 0);
  assert.equal(error.continuity.upstream_status, 401);
  assert.equal(error.error.code, "upstream_accounts_unavailable");
  assert.equal(response.headers.get("x-should-retry"), "false");
  assert.match(error.continuity.recovery, /Re-authenticate/);

  const { getModelInfo } = await import("../../src/sse/services/model.ts");
  const explicit = await getModelInfo(`anthropic/${nativeModel}`);
  assert.equal(explicit.provider, "anthropic");
  assert.equal(explicit.model, nativeModel);
  try {
    for (const disabledValue of ["false", "1", "yes", "on", "TRUE"]) {
      process.env.OMNIROUTE_CLAUDE_ACCOUNT_CONTINUITY_ONLY = disabledValue;
      assert.notEqual((await getModelInfo(nativeModel)).provider, "claude", disabledValue);
    }
  } finally {
    process.env.OMNIROUTE_CLAUDE_ACCOUNT_CONTINUITY_ONLY = "true";
  }
  await h.settingsDb.updateSettings({ preferClaudeCodeForUnprefixedClaudeModels: false });
  assert.notEqual((await getModelInfo(nativeModel)).provider, "claude");
});

// Keep the same entry point and harness for both groups; the continuity CI names this file.
await registerClaudeModelFallbackCases({ h, pool, sse, call });

// Short-wait settings (cooldownAwareRetry.ts), exercised here because this file is in the
// JC continuity workflow.
const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();

test("short wait: defaults to a 10 s limit, two waits and a 20 s budget", () => {
  const settings = resolveClaudeContinuityShortWaitSettings({});
  assert.equal(CLAUDE_CONTINUITY_SHORT_WAIT_DEFAULT_MS, 10_000);
  assert.deepEqual(settings, {
    enabled: true,
    maxRetries: 2,
    maxRetryWaitSec: 10,
    maxRetryWaitMs: 10_000,
    budgetMs: 20_000,
  });
});

test("short wait: 0 turns the wait off", () => {
  const settings = resolveClaudeContinuityShortWaitSettings({
    OMNIROUTE_CLAUDE_CONTINUITY_SHORT_WAIT_MS: "0",
  });
  assert.equal(settings.enabled, false);
  assert.equal(settings.maxRetries, 0);
  const decision = getCooldownAwareRetryDecision({
    retryAfter: inMs(2_000),
    settings,
    attempt: 0,
  });
  assert.equal(decision.shouldRetry, false);
});

test("short wait: the limit is clamped to 30 s and garbage falls back to the default", () => {
  assert.equal(
    resolveClaudeContinuityShortWaitSettings({
      OMNIROUTE_CLAUDE_CONTINUITY_SHORT_WAIT_MS: "999999",
    }).maxRetryWaitMs,
    30_000
  );
  assert.equal(
    resolveClaudeContinuityShortWaitSettings({ OMNIROUTE_CLAUDE_CONTINUITY_SHORT_WAIT_MS: "abc" })
      .maxRetryWaitMs,
    10_000
  );
  assert.equal(
    resolveClaudeContinuityShortWaitSettings({ OMNIROUTE_CLAUDE_CONTINUITY_SHORT_WAIT_MS: "-5" })
      .enabled,
    false
  );
});

test("short wait: a short cooldown is waited out; a one-hour lock and a third wait are not", () => {
  const settings = resolveClaudeContinuityShortWaitSettings({});
  assert.equal(
    getCooldownAwareRetryDecision({ retryAfter: inMs(5_000), settings, attempt: 0 }).shouldRetry,
    true
  );
  assert.equal(
    getCooldownAwareRetryDecision({ retryAfter: inMs(3_600_000), settings, attempt: 0 })
      .shouldRetry,
    false
  );
  assert.equal(
    getCooldownAwareRetryDecision({ retryAfter: inMs(5_000), settings, attempt: 2 }).shouldRetry,
    false
  );
});
