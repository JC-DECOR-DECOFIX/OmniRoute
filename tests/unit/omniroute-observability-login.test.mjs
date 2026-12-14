// A Claude account without login (refresh refused, token expired) and the alert it raises:
// report fields, the card and panel texts of the approved mock (2026-12-14), and the push
// notifier with one message per outage and one when the account comes back.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { buildUsageReport } from "../../scripts/ops/omniroute-observability/aggregate.mjs";

// 13/12/2026 20:51 in São Paulo, the moment the mock was drawn from.
const NOW = Date.parse("2026-12-13T23:51:00.000Z");
const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const C = "cccccccc-0000-4000-8000-000000000003";
const F = "ffffffff-0000-4000-8000-000000000004";
const SECRET = "sk-ant-oat01-SECRETSECRETSECRET";

/** The real Omni Route columns, including the error ones the account state comes from. */
export function loginFixture({ aLoggedIn = false } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE provider_connections (id TEXT PRIMARY KEY, provider TEXT, email TEXT,
      priority INTEGER, is_active INTEGER, test_status TEXT, rate_limited_until TEXT,
      error_code TEXT, last_error TEXT, last_error_at TEXT, last_error_type TEXT,
      access_token TEXT, refresh_token TEXT);
    CREATE TABLE call_logs (id TEXT PRIMARY KEY, timestamp TEXT, status INTEGER, model TEXT,
      requested_model TEXT, provider TEXT, account TEXT, connection_id TEXT, error_type TEXT,
      error_summary TEXT, correlation_id TEXT, request_type TEXT, api_key_id TEXT);
    CREATE TABLE key_value (namespace TEXT, key TEXT, value TEXT, PRIMARY KEY (namespace, key));
    CREATE TABLE quota_snapshots (id INTEGER PRIMARY KEY, provider TEXT, connection_id TEXT,
      window_key TEXT, remaining_percentage REAL, is_exhausted INTEGER, next_reset_at TEXT,
      window_duration_ms INTEGER, raw_data TEXT, created_at TEXT);
  `);
  const conn = db.prepare(
    `INSERT INTO provider_connections VALUES (?, 'claude', ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`
  );
  if (aLoggedIn) {
    conn.run(
      A,
      "giovannisanchesf@gmail.com",
      1,
      1,
      "active",
      null,
      null,
      null,
      null,
      SECRET,
      SECRET
    );
  } else {
    conn.run(
      A,
      "giovannisanchesf@gmail.com",
      1,
      0,
      "expired",
      "unrecoverable_refresh_error",
      `Refresh token expired (invalid_grant). Please re-authenticate this account. ${SECRET}`,
      "2026-12-13T18:26:58.175Z",
      "unrecoverable_refresh_error",
      SECRET,
      SECRET
    );
  }
  conn.run(B, "giovanni@jcdecor.com.br", 2, 1, "active", null, null, null, null, SECRET, SECRET);
  conn.run(C, "gigiosanches@gmail.com", 3, 1, "active", null, null, null, null, SECRET, SECRET);
  conn.run(
    F,
    "financeiro@jcdecor.com.br",
    4,
    0,
    "expired",
    "unrecoverable_refresh_error",
    "Refresh token consumed (unrecoverable_refresh_error).",
    "2026-10-16T04:10:35.330Z",
    "unrecoverable_refresh_error",
    SECRET,
    SECRET
  );
  db.prepare(
    `INSERT INTO call_logs VALUES ('r1', ?, 200, 'claude-opus-5-5', 'claude/claude-opus-5-5',
      'claude', 'giovanni@jcdecor.com.br', ?, NULL, NULL, NULL, NULL, NULL)`
  ).run(new Date(NOW - 60_000).toISOString(), B);
  const kv = db.prepare(`INSERT INTO key_value VALUES ('providerLimitsCache', ?, ?)`);
  kv.run(
    B,
    JSON.stringify({
      fetchedAt: new Date(NOW - 120_000).toISOString(),
      plan: "max",
      source: "auto",
      quotas: {
        "session (5h)": { used: 15, resetAt: "2026-12-14T02:50:00.000Z" },
        "weekly (7d)": { used: 4, resetAt: "2026-12-20T15:00:00.000Z" },
      },
    })
  );
  // C: weekly quota spent until 14/12 03h00 in São Paulo.
  kv.run(
    C,
    JSON.stringify({
      fetchedAt: new Date(NOW - 120_000).toISOString(),
      plan: "max",
      source: "auto",
      quotas: { "weekly (7d)": { used: 100, resetAt: "2026-12-14T06:00:00.000Z" } },
    })
  );
  return db;
}

const build = (db, now = NOW) =>
  buildUsageReport(db, { now, authorized: [A, B, C], gateway: { build: "test" } });

test("an account whose refresh was refused is reported without login since its error time", () => {
  const report = build(loginFixture());
  const a = report.accounts.find((x) => x.connectionId === A);
  assert.deepEqual(a.login, {
    state: "missing",
    since: "2026-12-13T18:26:58.175Z",
    cause: "refresh_refused",
  });
  // The stored error text never reaches the report.
  assert.ok(!JSON.stringify(report).includes("invalid_grant"));
  assert.ok(!JSON.stringify(report).includes(SECRET));
});

test("an exhausted account keeps its login; only accounts usable for Opus are counted", () => {
  const report = build(loginFixture());
  assert.equal(report.accounts.find((x) => x.connectionId === C).login, null);
  assert.equal(report.accounts.find((x) => x.connectionId === B).login, null);
  assert.deepEqual(report.pool.opus, { usable: 1, total: 3 });
});

test("an account outside the authorized pool is never counted in the Opus pool", () => {
  const report = build(loginFixture());
  const f = report.accounts.find((x) => x.connectionId === F);
  assert.equal(f.authorized, false);
  assert.equal(f.login.state, "missing");
  assert.equal(report.pool.opus.total, 3);
});

test("a login redone clears the state and the account counts again", () => {
  const report = build(loginFixture({ aLoggedIn: true }));
  assert.equal(report.accounts.find((x) => x.connectionId === A).login, null);
  assert.deepEqual(report.pool.opus, { usable: 2, total: 3 });
});

test("once the quota renews the exhausted account counts again", () => {
  const report = build(loginFixture(), Date.parse("2026-12-14T06:05:00.000Z"));
  assert.deepEqual(report.pool.opus, { usable: 2, total: 3 });
});

// ---------- Phone card ---------------------------------------------------------------------

import { createCardPublisher, render } from "../../scripts/ops/omniroute-observability/card.mjs";

const CARD = { timeZone: "America/Sao_Paulo", minIntervalMs: 300_000 };
const payload = (report, now = NOW) => ({
  ...report,
  observer: {
    status: "fresh",
    lastSuccessAt: new Date(now).toISOString(),
    lastError: null,
    pollIntervalMs: 15_000,
    servedAt: new Date(now).toISOString(),
  },
});
const kids = (doc) => doc.root.children;
const tableOf = (doc) => kids(doc).find((node) => node.type === "table");
const badgeOf = (doc, email) => tableOf(doc).rows.find((row) => row.conta.includes(email)).estado;

test("card: the account without login is a danger callout above the usage, as in the mock", () => {
  const doc = render(payload(build(loginFixture())), NOW, CARD);
  const alert = kids(doc)[0];
  assert.deepEqual(alert, {
    type: "callout",
    id: "login-alert",
    tone: "danger",
    title: "Conta sem login: giovannisanchesf@gmail.com",
    text: "Desde 15h26 (login vencido). Sobra 1 de 3 contas para o Opus. Refaça o login no Mac: Omni Route › Provedores › Claude › Reautenticar.",
  });
  assert.equal(kids(doc)[1].type, "keyvalue");
  assert.ok(!JSON.stringify(doc).includes(SECRET));
});

test("card: the state column names the missing login and the spent quota", () => {
  const doc = render(payload(build(loginFixture())), NOW, CARD);
  assert.deepEqual(badgeOf(doc, "giovannisanchesf@gmail.com"), {
    text: "Sem login desde 15h26",
    tone: "danger",
  });
  assert.deepEqual(badgeOf(doc, "gigiosanches@gmail.com"), {
    text: "Cota esgotada até 03h00",
    tone: "warning",
  });
  assert.equal(badgeOf(doc, "giovanni@jcdecor.com.br").text, "Ativa");
});

test("card: once the login is redone the alert goes away and the badge is the usual one", () => {
  const doc = render(payload(build(loginFixture({ aLoggedIn: true }))), NOW, CARD);
  assert.ok(!kids(doc).some((node) => node.type === "callout"));
  assert.ok(!badgeOf(doc, "giovannisanchesf@gmail.com").text.startsWith("Sem login"));
});

test("card: fewer than two usable accounts raises the alert even with every login in place", () => {
  const report = build(loginFixture({ aLoggedIn: true }));
  report.pool.opus = { usable: 1, total: 3 };
  const alert = kids(render(payload(report), NOW, CARD))[0];
  assert.equal(alert.type, "callout");
  assert.equal(alert.tone, "danger");
  assert.equal(alert.title, "Sobra 1 de 3 contas para o Opus");
  assert.equal(alert.text, "gigiosanches@gmail.com: Cota esgotada até 03h00.");
});

test("card: a report from before this change has no alert at all", () => {
  const report = build(loginFixture());
  delete report.pool.opus;
  for (const account of report.accounts) delete account.login;
  const doc = render(payload(report), NOW, CARD);
  assert.ok(!kids(doc).some((node) => node.type === "callout"));
});

test("card: an outage older than a day shows its date", () => {
  const later = Date.parse("2026-12-15T12:00:00.000Z");
  const doc = render(payload(build(loginFixture(), later), later), later, CARD);
  assert.match(kids(doc)[0].text, /^Desde 13\/12 15h26 \(login vencido\)\./);
});

test("card publisher: the alert appearing or going away is published without the interval", async () => {
  let clock = NOW;
  const writes = [];
  const quiet = render(payload(build(loginFixture({ aLoggedIn: true }))), NOW, CARD);
  const publish = createCardPublisher({
    read: async () => ({ version: "v1", updatedAt: NOW, text: JSON.stringify(quiet) }),
    write: async ({ text }) => {
      writes.push(JSON.parse(text));
      return { status: 200, version: `v${writes.length + 1}` };
    },
    minIntervalMs: 300_000,
    now: () => clock,
  });
  clock = NOW + 30_000;
  const alerting = render(payload(build(loginFixture()), clock), clock, CARD);
  assert.equal(await publish(alerting), "written");
  // Another change without a change of alert still waits for the interval.
  clock += 30_000;
  const other = structuredClone(alerting);
  other.fallback += " ";
  assert.equal(await publish(other), "waiting");
  clock += 30_000;
  assert.equal(await publish(quiet), "written");
  assert.equal(writes.length, 2);
});

// ---------- Push notifier ------------------------------------------------------------------

import {
  createLoginNotifier,
  fileStore,
  imessageArgs,
  loginNotices,
  notifySettings,
} from "../../scripts/ops/omniroute-observability/notify.mjs";

const TZ = "America/Sao_Paulo";
const memoryStore = (initial = null) => {
  const box = { value: initial, saves: 0 };
  return {
    box,
    load: () => box.value,
    save: (value) => {
      box.value = structuredClone(value);
      box.saves += 1;
    },
  };
};

test("notice texts are the mock's: one for the outage, one for the return", () => {
  const down = loginNotices(build(loginFixture()), {}, { timeZone: TZ, now: NOW });
  assert.deepEqual(down.send, [
    {
      kind: "down",
      connectionId: A,
      title: "Conta Claude sem login: giovannisanchesf@gmail.com",
      body: "Desde 15h26. Sobra 1 de 3 contas para o Opus. Refaça o login no Mac: Omni Route › Provedores › Claude › Reautenticar.",
    },
  ]);
  const up = loginNotices(
    build(loginFixture({ aLoggedIn: true })),
    { [A]: { email: "giovannisanchesf@gmail.com" } },
    { timeZone: TZ, now: NOW }
  );
  assert.deepEqual(up.send, [
    {
      kind: "up",
      connectionId: A,
      title: "Conta Claude de volta: giovannisanchesf@gmail.com",
      body: "Sobra 2 de 3 contas para o Opus.",
    },
  ]);
});

test("notifier: one message per outage, one on return, nothing in between", async () => {
  const sent = [];
  const store = memoryStore();
  const notifier = createLoginNotifier({
    channel: "test",
    send: async (m) => sent.push(m.title),
    load: store.load,
    save: store.save,
    timeZone: TZ,
    now: () => NOW,
  });
  await notifier(build(loginFixture()));
  await notifier(build(loginFixture()));
  await notifier(build(loginFixture()));
  assert.deepEqual(sent, ["Conta Claude sem login: giovannisanchesf@gmail.com"]);
  await notifier(build(loginFixture({ aLoggedIn: true })));
  await notifier(build(loginFixture({ aLoggedIn: true })));
  assert.deepEqual(sent, [
    "Conta Claude sem login: giovannisanchesf@gmail.com",
    "Conta Claude de volta: giovannisanchesf@gmail.com",
  ]);
  // A second outage of the same account is a new message.
  await notifier(build(loginFixture()));
  assert.equal(sent.length, 3);
});

test("notifier: the dedupe survives a restart through the saved state", async () => {
  const store = memoryStore();
  const sent = [];
  const make = () =>
    createLoginNotifier({
      channel: "test",
      send: async (m) => sent.push(m.title),
      load: store.load,
      save: store.save,
      timeZone: TZ,
      now: () => NOW,
    });
  await make()(build(loginFixture()));
  await make()(build(loginFixture()));
  assert.equal(sent.length, 1);
});

test("notifier: a state saved for another channel starts over, so the new channel hears it", async () => {
  const store = memoryStore({ channel: "none", down: { [A]: { email: "x" } } });
  const sent = [];
  const notifier = createLoginNotifier({
    channel: "imessage",
    send: async (m) => sent.push(m.title),
    load: store.load,
    save: store.save,
    timeZone: TZ,
    now: () => NOW,
  });
  await notifier(build(loginFixture()));
  assert.deepEqual(sent, ["Conta Claude sem login: giovannisanchesf@gmail.com"]);
  assert.equal(store.box.value.channel, "imessage");
});

test("notifier: a failed send is retried after a pause, not on every poll", async () => {
  let clock = NOW;
  let fail = true;
  const tries = [];
  const logs = [];
  const store = memoryStore();
  const notifier = createLoginNotifier({
    channel: "test",
    send: async (m) => {
      tries.push(m.title);
      if (fail) throw new Error("Messages not running");
    },
    load: store.load,
    save: store.save,
    timeZone: TZ,
    now: () => clock,
    log: (line) => logs.push(line),
  });
  await notifier(build(loginFixture(), clock));
  clock += 15_000;
  await notifier(build(loginFixture(), clock));
  assert.equal(tries.length, 1);
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /giovannisanchesf|Messages not running/);
  clock += 5 * 60_000;
  fail = false;
  await notifier(build(loginFixture(), clock));
  assert.equal(tries.length, 2);
  clock += 15_000;
  await notifier(build(loginFixture(), clock));
  assert.equal(tries.length, 2);
});

test("notifier: an unreadable report or an account leaving the pool sends nothing", async () => {
  const sent = [];
  const store = memoryStore({ channel: "test", down: { [F]: { email: "financeiro" } } });
  const notifier = createLoginNotifier({
    channel: "test",
    send: async (m) => sent.push(m.title),
    load: store.load,
    save: store.save,
    timeZone: TZ,
    now: () => NOW,
  });
  await notifier(null);
  await notifier({ schema: "other" });
  assert.deepEqual(sent, []);
  await notifier(build(loginFixture({ aLoggedIn: true })));
  // F is not authorized: no "de volta" for it, and it leaves the saved state.
  assert.deepEqual(sent, []);
  assert.deepEqual(store.box.value.down, {});
});

test("notify settings: off by default; iMessage needs a recipient", () => {
  const dir = "/Users/x/.omniroute/observability";
  assert.deepEqual(notifySettings({}, `${dir}/config.json`), {
    channel: "none",
    to: null,
    stateFile: `${dir}/notify-state.json`,
  });
  assert.throws(
    () => notifySettings({ notify: { channel: "imessage" } }, `${dir}/config.json`),
    /to/
  );
  assert.throws(
    () => notifySettings({ notify: { channel: "sms" } }, `${dir}/config.json`),
    /channel/
  );
  assert.throws(
    () =>
      notifySettings({ notify: { channel: "none", stateFile: "rel.json" } }, `${dir}/config.json`),
    /absolute/
  );
  assert.deepEqual(
    notifySettings({ notify: { channel: "imessage", to: "+5511999990000" } }, `${dir}/config.json`)
      .channel,
    "imessage"
  );
});

test("iMessage adapter: the recipient and the text go as arguments, never inside the script", () => {
  const args = imessageArgs("+5511999990000", 'Conta "x"; do shell script "rm"');
  assert.equal(args[0], "-e");
  assert.doesNotMatch(args[1], /5511999990000|do shell script "rm"/);
  assert.match(args[1], /on run argv/);
  assert.deepEqual(args.slice(2), ["+5511999990000", 'Conta "x"; do shell script "rm"']);
});

// ---------- Edge cases from the review of 41dea99 -------------------------------------------

import { mkdtempSync, writeFileSync as writeFile, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";

const loginOf = (report, id) => report.accounts.find((a) => a.connectionId === id).login;

test("a database without the error columns still reads, with an expired status as no login", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE provider_connections (id TEXT PRIMARY KEY, provider TEXT, email TEXT,
      priority INTEGER, is_active INTEGER, test_status TEXT, rate_limited_until TEXT);
    CREATE TABLE call_logs (id TEXT PRIMARY KEY, timestamp TEXT, status INTEGER, model TEXT,
      requested_model TEXT, provider TEXT, account TEXT, connection_id TEXT, error_type TEXT,
      error_summary TEXT, correlation_id TEXT, request_type TEXT, api_key_id TEXT);
    CREATE TABLE key_value (namespace TEXT, key TEXT, value TEXT, PRIMARY KEY (namespace, key));
    CREATE TABLE quota_snapshots (id INTEGER PRIMARY KEY, provider TEXT, connection_id TEXT,
      window_key TEXT, remaining_percentage REAL, is_exhausted INTEGER, next_reset_at TEXT,
      window_duration_ms INTEGER, raw_data TEXT, created_at TEXT);
  `);
  const conn = db.prepare(
    `INSERT INTO provider_connections VALUES (?, 'claude', ?, ?, ?, ?, NULL)`
  );
  conn.run(A, "a@x", 1, 0, "expired");
  conn.run(B, "b@x", 2, 1, "active");
  conn.run(C, "c@x", 3, 1, "active");
  const report = build(db);
  assert.deepEqual(loginOf(report, A), { state: "missing", since: null, cause: "expired" });
  assert.equal(loginOf(report, B), null);
});

test("a refused refresh named only in the error text counts; an inactive account without it does not", () => {
  const db = loginFixture({ aLoggedIn: true });
  db.prepare(
    `UPDATE provider_connections SET is_active = 0, test_status = 'unavailable', error_code = NULL,
     last_error_type = NULL, last_error = 'Refresh token revoked by the provider',
     last_error_at = '2026-12-13T18:26:58.175Z' WHERE id = ?`
  ).run(A);
  db.prepare(`UPDATE provider_connections SET is_active = 0 WHERE id = ?`).run(C);
  const report = build(db);
  assert.equal(loginOf(report, A).cause, "refresh_refused");
  assert.equal(loginOf(report, C), null);
});

test("card: the account that served the last request still shows its lost login", () => {
  const db = loginFixture();
  db.prepare(`UPDATE call_logs SET connection_id = ?, account = 'giovannisanchesf@gmail.com'`).run(
    A
  );
  const doc = render(payload(build(db)), NOW, CARD);
  assert.deepEqual(badgeOf(doc, "giovannisanchesf"), {
    text: "Sem login desde 15h26",
    tone: "danger",
  });
});

test("state file: missing or unreadable starts empty; a save is private", async (t) => {
  const dir = mkdtempSync(joinPath(tmpdir(), "notify-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = joinPath(dir, "notify-state.json");
  const sent = [];
  const run = () =>
    createLoginNotifier({
      channel: "test",
      send: async (m) => sent.push(m.title),
      ...fileStore(path),
      timeZone: TZ,
      now: () => NOW,
    })(build(loginFixture()));
  await run();
  assert.equal(sent.length, 1);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  await run();
  assert.equal(sent.length, 1);
  writeFile(path, "{not json");
  await run();
  assert.equal(sent.length, 2);
});

test("notify settings: a recipient that could read as an option is refused", () => {
  const cfg = "/Users/x/.omniroute/observability/config.json";
  assert.throws(
    () => notifySettings({ notify: { channel: "imessage", to: "-e@x.com" } }, cfg),
    /to/
  );
  assert.equal(
    notifySettings({ notify: { channel: "imessage", to: "giovanni@jcdecor.com.br" } }, cfg).to,
    "giovanni@jcdecor.com.br"
  );
});
