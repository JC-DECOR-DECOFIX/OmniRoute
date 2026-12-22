// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi, beforeEach, afterEach } from "vitest";
vi.mock("next-intl", () => ({
  useTranslations: () => Object.assign((key: string) => key, { rich: (key: string) => key }),
}));
import OAuthModal from "@/shared/components/OAuthModal";

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
async function show() {
  const onSuccess = vi.fn();
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    if (String(input).endsWith("/start-callback-server"))
      return Response.json({
        authUrl: "https://example.invalid/",
        redirectUri: "http://localhost:1455/auth/callback",
        codeVerifier: "fixture",
      });
    return Response.json({ success: false, error: "A conta não confere." }, { status: 409 });
  });
  vi.stubGlobal("fetch", fetchMock);
  await act(async () =>
    root.render(
      <OAuthModal
        isOpen
        provider="codex"
        providerInfo={{ name: "Codex" }}
        onClose={vi.fn()}
        onSuccess={onSuccess}
        reauthConnection={{ id: "selected" }}
      />
    )
  );
  return { open, fetchMock, onSuccess };
}
it("surfaces 409 and never launches a second authorization", async () => {
  const { open, fetchMock, onSuccess } = await show();
  await act(async () => vi.advanceTimersByTimeAsync(305000).then(() => {}));
  expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual([
    "/api/oauth/codex/start-callback-server",
    "/api/oauth/codex/poll-callback",
  ]);
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({
    connectionId: "selected",
  });
  expect(container.textContent).toContain("A conta não confere.");
  expect(open).toHaveBeenCalledTimes(1);
  expect(onSuccess).not.toHaveBeenCalled();
});
it.each([
  "eyJexample.fake.fixture",
  JSON.stringify({
    accessToken: "eyJexample.fake.fixture",
    user: { email: "x@example.com" },
    expires: "2030-01-01",
  }),
])("blocks import-only paste on targeted renewal (%#)", async (value) => {
  const { fetchMock, onSuccess } = await show();
  const input = container.querySelector("input[placeholder*='callback']")!;
  expect(input).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const button = Array.from(container.querySelectorAll("button")).find(
    (b) => b.textContent === "connect"
  )!;
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
  await act(async () => vi.advanceTimersByTimeAsync(305000).then(() => {}));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(onSuccess).not.toHaveBeenCalled();
  expect(container.textContent).toContain("errorImportAccessToken");
});
