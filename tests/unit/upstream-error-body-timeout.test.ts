import assert from "node:assert/strict";
import test from "node:test";

// The regular body timeout is environment-configurable; use a short bound without
// sleeping until the emergency test watchdog. Everything upstream is mocked.
process.env.FETCH_BODY_TIMEOUT_MS = "20";
const { BaseExecutor } = await import("../../open-sse/executors/base.ts");
const { AntigravityExecutor } = await import("../../open-sse/executors/antigravity.ts");
const { parseUpstreamError } = await import("../../open-sse/utils/error.ts");
const { restoreUpstreamErrorBody } = await import("../../open-sse/utils/upstreamErrorBody.ts");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const {
  buildFinalAntigravityResult,
  sendAntigravityRequest,
  toSafeAntigravityLog,
  tryEmbedLongRetryAfter,
} = await import("../../open-sse/executors/antigravity/executeAttempt.ts");
const { resetDbInstance } = await import("../../src/lib/db/core.ts");
test.after(() => resetDbInstance());

function stalledResponse(status: number, headers?: HeadersInit) {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"error":'));
      // No more bytes and no EOF, as with an upstream dying after sending headers.
    },
    cancel() {
      cancelled = true;
      // Cancellation must be requested, but waiting for the upstream to acknowledge
      // cancellation would defeat the deadline.
      return new Promise<void>(() => {});
    },
  });
  return { response: new Response(body, { status, headers }), cancelled: () => cancelled };
}

async function withWatchdog<T>(promise: Promise<T>, watchdogMs = 1_500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("stalled past the body timeout")), watchdogMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

for (const text of ['{"error":"cota esgotada"}', null]) {
  test(`restored ${text === null ? "empty" : "complete"} upstream error strips stale body headers`, async () => {
    const upstream = new Response("original", {
      status: 429,
      statusText: "Too Many Requests",
      headers: {
        "Content-Encoding": "gzip",
        "Content-Length": "500",
        "Transfer-Encoding": "chunked",
        "Content-Type": "application/problem+json; charset=utf-8",
        "Retry-After": "90",
        "X-Request-Id": "synthetic-request",
      },
    });
    const restored = restoreUpstreamErrorBody(upstream, text);

    assert.equal(restored.status, 429);
    assert.equal(restored.statusText, "Too Many Requests");
    assert.equal(restored.headers.get("retry-after"), "90");
    assert.equal(restored.headers.get("x-request-id"), "synthetic-request");
    assert.equal(restored.headers.get("content-type"), "application/problem+json; charset=utf-8");
    for (const header of ["content-encoding", "content-length", "transfer-encoding"]) {
      assert.equal(restored.headers.has(header), false, `${header} describes the discarded body`);
      assert.equal(upstream.headers.has(header), true, "input headers stay unchanged");
    }
    assert.equal(await restored.text(), text ?? "");
  });
}

test("Claude executor stops waiting for a stalled 400 without retrying or changing status", async (t) => {
  const failure = stalledResponse(400, { "content-type": "application/json" });
  const request = t.mock.method(globalThis, "fetch", async () => failure.response);
  const result = await withWatchdog(
    new BaseExecutor("claude", { baseUrl: "https://api.anthropic.com/v1/messages" }).execute({
      model: "claude-sonnet-5-5",
      body: { messages: [{ role: "user", content: "synthetic" }], max_tokens: 1 },
      stream: false,
      credentials: {},
      skipUpstreamRetry: true,
    })
  );
  assert.equal(request.mock.callCount(), 1);
  assert.equal(result.response.status, 400);
  assert.equal(
    (await parseUpstreamError(result.response, "claude")).message,
    "Upstream error: 400"
  );
  assert.equal(failure.cancelled(), true);
});

test("stalled 429 diagnostics preserve status and Retry-After instead of stalling", async () => {
  const failure = stalledResponse(429, { "retry-after": "90" });
  const result = await withWatchdog(parseUpstreamError(failure.response, "claude"));
  assert.equal(result.statusCode, 429);
  assert.equal(result.retryAfterMs, 90_000);
  assert.equal(result.message, "Upstream error: 429");
  assert.equal(failure.cancelled(), true);
});

test("oversized 529 diagnostics are discarded and remain an upstream error", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(256 * 1024 + 1));
    },
    cancel() {
      cancelled = true;
    },
  });
  const result = await parseUpstreamError(new Response(body, { status: 529 }), "claude");
  assert.equal(result.statusCode, 529);
  assert.equal(result.message, "Upstream error: 529");
  assert.equal(result.retryAfterMs, null);
  assert.equal(cancelled, true);
});

test("Antigravity final 422 cancels a stalled body and keeps Retry-After", async () => {
  const failure = stalledResponse(422, { "retry-after": "90" });
  const result = await withWatchdog(
    buildFinalAntigravityResult(false, failure.response, "", {}, {}, "synthetic", null, () => {})
  );
  const error = await parseUpstreamError(result.response, "antigravity");
  assert.equal(error.statusCode, 422);
  assert.equal(error.retryAfterMs, 90_000);
  assert.equal(failure.cancelled(), true);
});

test("Antigravity project-header retry cancels the abandoned 403 without waiting", async (t) => {
  const rejected = stalledResponse(403);
  const accepted = new Response("retry result");
  const projectHeaders: Array<string | null> = [];
  const request = t.mock.method(globalThis, "fetch", async (_url, init) => {
    projectHeaders.push(new Headers(init?.headers).get("x-goog-user-project"));
    return projectHeaders.length === 1 ? rejected.response : accepted;
  });

  const result = await withWatchdog(
    sendAntigravityRequest(
      "antigravity",
      "https://example.invalid/v1",
      "gemini-2.5-flash",
      {},
      { project: "synthetic-project" },
      {},
      false,
      null,
      toSafeAntigravityLog(null),
      0
    )
  );

  assert.equal(request.mock.callCount(), 2);
  assert.deepEqual(projectHeaders, ["synthetic-project", null]);
  assert.equal(result.finalHeaders["x-goog-user-project"], undefined);
  assert.equal(result.response, accepted);
  assert.equal(await result.response.text(), "retry result");
  assert.equal(rejected.cancelled(), true, "the first response has no remaining consumer");
});

test("Antigravity long 429 waits remain advertised even if the body has no EOF", async () => {
  const failure = stalledResponse(429, { "retry-after": "91" });
  const result = await withWatchdog(
    tryEmbedLongRetryAfter(failure.response, 91_000, "", {}, {}, undefined)
  );
  assert.ok(result);
  const error = await parseUpstreamError(result.response, "antigravity");
  assert.equal(error.statusCode, 429);
  assert.equal(error.retryAfterMs, 91_000);
  assert.equal(failure.cancelled(), true);
});

function callChatCore(provider: string, model: string) {
  const body = { messages: [{ role: "user", content: "synthetic" }], stream: false };
  return withWatchdog(
    handleChatCore({
      body,
      modelInfo: { provider, model },
      credentials: { apiKey: "synthetic" },
      clientRawRequest: new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      skipUpstreamRetry: true,
    })
  );
}

test("ModelScope skips blind retry when 429 diagnostics stall and preserves Retry-After", async (t) => {
  const failure = stalledResponse(429, { "retry-after": "90" });
  const request = t.mock.method(globalThis, "fetch", async () => failure.response);
  const result = await callChatCore("modelscope", "Qwen/Qwen3-8B");
  assert.equal(result.response.status, 429);
  assert.equal(result.response.headers.get("retry-after"), "90");
  assert.equal(request.mock.callCount(), 1);
  assert.equal(failure.cancelled(), true);
});

test("Antigravity chat handler does not rotate on an unreadable 422 diagnostic", async (t) => {
  const failure = stalledResponse(422, { "retry-after": "90" });
  const request = t.mock.method(AntigravityExecutor.prototype, "execute", async () => ({
    response: failure.response,
    url: "https://example.invalid/",
    headers: {},
    transformedBody: {},
  }));
  const result = await callChatCore("antigravity", "gemini-2.5-flash");
  assert.equal(result.response.status, 422);
  assert.equal(result.response.headers.get("retry-after"), "90");
  assert.equal(request.mock.callCount(), 1);
  assert.equal(failure.cancelled(), true);
});
