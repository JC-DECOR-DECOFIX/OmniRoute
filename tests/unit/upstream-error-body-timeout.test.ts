import assert from "node:assert/strict";
import test from "node:test";

// The regular body timeout is environment-configurable; use a short bound without
// sleeping until the emergency test watchdog. Everything upstream is mocked.
process.env.FETCH_BODY_TIMEOUT_MS = "20";
const { BaseExecutor } = await import("../../open-sse/executors/base.ts");
const { parseUpstreamError } = await import("../../open-sse/utils/error.ts");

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

async function withWatchdog<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("stalled past the body timeout")), 300);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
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
