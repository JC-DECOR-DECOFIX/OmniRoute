import { FETCH_BODY_TIMEOUT_MS } from "../config/constants.ts";

const MAX_ERROR_BODY_READ_MS = 5_000;
const MAX_ERROR_BODY_BYTES = 256 * 1024;

/** Error diagnostics should not consume the budget reserved for a model response. */
export async function readUpstreamErrorBody(response: Response): Promise<string | null> {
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
