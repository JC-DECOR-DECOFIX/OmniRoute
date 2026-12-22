import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-7737-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const { persistOAuthConnection } = await import("../../src/lib/oauth/connectionPersistence.ts");

async function resetStorage() {
  core.resetDbInstance();
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      if (fs.existsSync(TEST_DATA_DIR)) {
        fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
      }
      break;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if ((code === "EBUSY" || code === "EPERM") && attempt < 9) {
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
      } else {
        throw error;
      }
    }
  }
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

test.beforeEach(async () => {
  await resetStorage();
});
test.after(async () => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

test("persistOAuthConnection must not merge two distinct Codex accounts that share an email but have different chatgptUserId and no workspaceId", async () => {
  const accountA = await persistOAuthConnection("codex", {
    email: "shared@example.com",
    accessToken: "token-account-a",
    refreshToken: "refresh-account-a",
    expiresIn: 3600,
    providerSpecificData: { chatgptUserId: "user-a" },
  });

  const accountB = await persistOAuthConnection("codex", {
    email: "shared@example.com",
    accessToken: "token-account-b",
    refreshToken: "refresh-account-b",
    expiresIn: 3600,
    providerSpecificData: { chatgptUserId: "user-b" },
  });

  const rows = await providersDb.getProviderConnections({ provider: "codex" });

  assert.notEqual(
    accountB.id,
    accountA.id,
    "second Codex login must create a distinct connection, not reuse the first account's row"
  );
  assert.equal(rows.length, 2, "both Codex accounts must persist as separate connections");

  const rowA = rows.find((row: { id: string }) => row.id === accountA.id);
  assert.equal(
    rowA?.accessToken,
    "token-account-a",
    "account A's access token must survive account B's login unmodified"
  );
});

test("persistOAuthConnection still merges a re-login for the SAME Codex chatgptUserId with no workspaceId", async () => {
  const first = await persistOAuthConnection("codex", {
    email: "solo@example.com",
    accessToken: "token-first",
    refreshToken: "refresh-first",
    expiresIn: 3600,
    providerSpecificData: { chatgptUserId: "user-solo" },
  });

  const second = await persistOAuthConnection("codex", {
    email: "solo@example.com",
    accessToken: "token-second",
    refreshToken: "refresh-second",
    expiresIn: 3600,
    providerSpecificData: { chatgptUserId: "user-solo" },
  });

  assert.equal(
    second.id,
    first.id,
    "re-authenticating the same Codex user must update the same row"
  );

  const rows = await providersDb.getProviderConnections({ provider: "codex" });
  assert.equal(
    rows.length,
    1,
    "no duplicate connection should be created for the same chatgptUserId"
  );
  assert.equal(rows[0]?.accessToken, "token-second", "the row must reflect the latest tokens");
});

test("targeted login preserves the selected OAuth connection and refuses account changes before writing", async () => {
  const { OAuthBindingError, findExistingOAuthConnectionMatch } =
    await import("../../src/lib/oauth/connectionPersistence.ts");
  for (const provider of ["claude", "codex"]) {
    const email = provider + "@example.com";
    const identity =
      provider === "claude"
        ? { accountUUID: "userA", organizationUUID: "orgA", cliUserID: "preserve" }
        : { workspaceId: "teamA", chatgptUserId: "userA" };
    const current = { email, providerSpecificData: identity, accessToken: "old" };
    const a = await persistOAuthConnection(provider, current);
    const id = a.id;
    const other =
      provider === "claude"
        ? { accountUUID: "userB", organizationUUID: "orgB" }
        : { workspaceId: "teamB", chatgptUserId: "userB" };
    const b = await persistOAuthConnection(provider, {
      email: "other-" + email,
      accessToken: "independent",
      providerSpecificData: other,
    });
    assert.throws(
      () => findExistingOAuthConnectionMatch([b, a], provider, b, id),
      OAuthBindingError
    );
    const ids = async () =>
      (await providersDb.getProviderConnections({ provider })).map((row) => row.id).sort();
    const originalIds = await ids();
    const read = async () => providersDb.getProviderConnectionById(id);
    const refreshCircuit = { streak: 7, until: Date.now() + 14400000, lastFailAt: Date.now() };
    await providersDb.updateProviderConnection(id, {
      lastErrorSource: "oauth",
      providerSpecificData: { ...identity, refreshCircuit, operatorSetting: "keep" },
    });
    const before = await read();
    assert.deepEqual(before?.providerSpecificData.refreshCircuit, refreshCircuit);
    for (const input of [
      { email: b.email, providerSpecificData: other },
      { email: undefined, providerSpecificData: identity },
      { email, providerSpecificData: {} },
      { email, providerSpecificData: other },
      {
        email,
        providerSpecificData:
          provider === "claude"
            ? { ...identity, accountUUID: "different" }
            : { ...identity, chatgptUserId: "different" },
      },
      {
        email,
        providerSpecificData:
          provider === "claude"
            ? { ...identity, organizationUUID: "different" }
            : { ...identity, workspaceId: "different" },
      },
    ]) {
      await assert.rejects(
        persistOAuthConnection(provider, { ...input, accessToken: "wrong" }, id),
        OAuthBindingError
      );
      assert.deepEqual(await read(), before);
    }
    await assert.rejects(persistOAuthConnection(provider, current, "gone"), OAuthBindingError);
    await assert.rejects(persistOAuthConnection(provider, current, ""), OAuthBindingError);
    await assert.rejects(
      persistOAuthConnection(provider === "claude" ? "codex" : "claude", current, id),
      OAuthBindingError
    );
    assert.deepEqual(await ids(), originalIds);
    assert.deepEqual(await read(), before);
    const renewed = await persistOAuthConnection(
      provider,
      {
        ...current,
        accessToken: "renewed",
        id: "wrong",
        provider: "wrong",
        providerSpecificData: { ...identity, cliUserID: "changed" },
      },
      id
    );
    assert.equal(renewed.id, id);
    assert.equal(renewed.provider, provider);
    if (provider === "claude") assert.equal(renewed.providerSpecificData.cliUserID, "preserve");
    const saved = await read();
    assert.equal(saved?.accessToken, "renewed");
    assert.equal(saved?.providerSpecificData.refreshCircuit, undefined);
    assert.equal(saved?.providerSpecificData.operatorSetting, "keep");
    assert.equal(saved?.lastErrorSource ?? null, null);
    assert.equal((await providersDb.getProviderConnectionById(b.id))?.accessToken, "independent");
    assert.deepEqual(await ids(), originalIds);
  }
});
test("exchange and polling keep the reauthentication target through schema validation", async () => {
  const { oauthExchangeSchema, oauthPollSchema } =
    await import("../../src/shared/validation/schemas/auth.ts");
  const data = {
    connectionId: "selected",
    code: "fixture",
    redirectUri: "http://localhost",
    deviceCode: "fixture",
  };
  for (const schema of [oauthExchangeSchema, oauthPollSchema]) {
    assert.equal(schema.parse(data).connectionId, "selected");
    assert.equal(schema.safeParse({ ...data, connectionId: "" }).success, false);
  }
});
