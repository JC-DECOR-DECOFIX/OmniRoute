// @vitest-environment node
import { it, expect, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  wrong: () => ({ accessToken: "fixture", email: "other@example.com" }),
  checked: vi.fn(),
  saved: vi.fn(),
  create: vi.fn(),
  release: vi.fn(),
  complete: vi.fn(),
  ping: vi.fn(() => true),
}));
vi.mock("@/lib/db/core", () => ({ pingDb: fixture.ping, isCloud: true }));
vi.mock("@/shared/utils/apiAuth", () => ({
  isAuthRequired: () => false,
  isAuthenticated: () => true,
}));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: () => "mock" }));
vi.mock("@/lib/cloudSync", () => ({ syncToCloud: vi.fn() }));
vi.mock("@/lib/oauth/utils/server", () => ({ startLocalServer: vi.fn() }));
vi.mock("@/lib/oauth/providers", () => ({
  getProvider: () => ({ flowType: "authorization_code_pkce" }),
  exchangeTokens: fixture.wrong,
  pollForToken: () => ({ success: true, tokens: fixture.wrong() }),
  finalizeTokens: fixture.wrong,
}));
vi.mock("@/lib/oauth/deviceFlowTickets", () => ({
  claimDeviceFlowTicket: () => ({ connectionId: "selected" }),
  releaseDeviceFlowTicket: fixture.release,
  completeDeviceFlowTicket: fixture.complete,
}));
vi.mock("@omniroute/open-sse/utils/proxyFetch.ts", () => ({
  runWithProxyContextOrDirect: (_: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/models", () => ({
  resolveProxyForProvider: () => null,
  isCloudEnabled: () => false,
  getProviderConnections: () => [],
  createProviderConnection: fixture.create,
  updateProviderConnection: (id: string, data: unknown, validate: (row: unknown) => void) => {
    fixture.checked(id);
    validate({
      id,
      provider: id === "claude" ? "claude" : "codex",
      authType: "oauth",
      email: "chosen@example.com",
    });
    fixture.saved(data);
  },
}));
import { POST } from "@/app/api/oauth/[provider]/[action]/route";
import { POST as complete } from "@/app/api/codex/connect/[token]/route";
import { GET } from "@/app/api/health/ping/route";

const request = (connectionId: string) =>
  new Request("http://localhost/", {
    method: "POST",
    body: JSON.stringify({
      connectionId,
      deviceCode: "fixture",
      code: "fixture",
      redirectUri: "http://localhost/callback",
      codeVerifier: "fixture",
      access_token: "fixture",
    }),
  });
it.each([
  ["claude", "exchange"],
  ["codex", "exchange"],
  ["claude", "poll"],
  ["codex", "poll"],
  ["codex", "poll-callback"],
  ["codex", "device-complete"],
])("rejects a changed account in %s %s", async (provider, action) => {
  if (action === "poll-callback")
    Object.assign(globalThis, {
      __pkceCallbackStates: {
        codex: { callbackParams: { code: "fixture", state: "s" }, state: "s", close: vi.fn() },
      },
    });
  const res = await POST(request(provider), { params: Promise.resolve({ provider, action }) });
  expect(res.status).toBe(409);
  expect(fixture.checked).toHaveBeenLastCalledWith(provider);
  expect(await res.json()).toMatchObject({
    success: false,
    error: expect.stringContaining("A conta não confere"),
  });
  expect(fixture.saved).not.toHaveBeenCalled();
  expect(fixture.create).not.toHaveBeenCalled();
});
it("uses the ticket binding and releases a rejected ticket", async () => {
  const res = await complete(request("ignored"), { params: Promise.resolve({ token: "fixture" }) });
  expect(res.status).toBe(409);
  expect(fixture.checked).toHaveBeenLastCalledWith("selected");
  expect(fixture.release).toHaveBeenCalledWith("fixture");
  expect(fixture.complete).not.toHaveBeenCalled();
  expect(fixture.saved).not.toHaveBeenCalled();
  expect(fixture.create).not.toHaveBeenCalled();
});
it("advertises the exact policy only with a healthy database", async () => {
  const ok = await GET();
  expect(ok.status).toBe(200);
  expect(ok.headers.get("X-JC-Reauth")).toBe("same-account-v1");
  fixture.ping.mockReturnValueOnce(false);
  const bad = await GET();
  expect(bad.status).toBe(503);
  expect(bad.headers.has("X-JC-Reauth")).toBe(false);
});
