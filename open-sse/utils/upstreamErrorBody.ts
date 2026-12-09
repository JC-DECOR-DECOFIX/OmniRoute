import { FETCH_BODY_TIMEOUT_MS } from "../config/constants.ts";
import { stripStaleEncodingHeaders } from "./upstreamResponseHeaders.ts";

const MAX_ERROR_BODY_READ_MS = 5_000;
const MAX_ERROR_BODY_BYTES = 256 * 1024;

const reads = new WeakMap<Response, Promise<string | null>>();

/** Own the original body instead of teeing it; later readers share the bounded result. */
export function readUpstreamErrorBody(response: Response): Promise<string | null> {
  let read = reads.get(response);
  if (!read) {
    read = consumeUpstreamErrorBody(response).catch(() => null);
    reads.set(response, read);
  }
  return read;
}

/** Recreate an inspected response when another layer expects an unread body. */
export function restoreUpstreamErrorBody(response: Response, text: string | null): Response {
  return new Response(text === null ? null : new TextEncoder().encode(text), {
    status: response.status,
    statusText: response.statusText,
    headers: stripStaleEncodingHeaders(response.headers),
  });
}

/** Cancel only a body owned by the caller that is now abandoning this attempt. */
export function discardUpstreamBody(response: Response): void {
  if (!response.bodyUsed && response.body && !response.body.locked) {
    void response.body.cancel().catch(() => {});
  }
}

async function consumeUpstreamErrorBody(response: Response): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const timeoutMs =
    FETCH_BODY_TIMEOUT_MS > 0
      ? Math.min(FETCH_BODY_TIMEOUT_MS, MAX_ERROR_BODY_READ_MS)
      : MAX_ERROR_BODY_READ_MS;
  const decoder = new TextDecoder();
  const expiresAt = Date.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let complete = false;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });

  const consume = async () => {
    let totalBytes = 0;
    let text = "";
    while (Date.now() < expiresAt) {
      const next = await reader.read();
      if (next.done) {
        complete = true;
        return text + decoder.decode();
      }
      totalBytes += next.value.byteLength;
      if (totalBytes > MAX_ERROR_BODY_BYTES) return null;
      text += decoder.decode(next.value, { stream: true });
    }
    return null;
  };

  try {
    return await Promise.race([consume(), deadline]);
  } finally {
    clearTimeout(timer);
    // Do not wait for an upstream or a tee's other consumer to acknowledge cancel.
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
