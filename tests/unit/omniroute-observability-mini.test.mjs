import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import {
  createMirror,
  createLauncher,
  protectedGateway,
  launchProvider,
  isMiniTunnel,
} from "../../scripts/ops/omniroute-observability/mini-client.mjs";
const id = "a".repeat(24);
const config = { artifactId: id, sourceId: "b".repeat(24), miniAddress: "100.64.0.7" };
function sample(offset = 0) {
  const at = new Date(Date.now() + offset).toISOString();
  return {
    schema: "omni-route-usage/v1",

    generatedAt: at,
    observer: { servedAt: at, lastSuccessAt: at, status: "fresh", lastError: null },
    current: null,
    pool: { authorized: ["one"] },
    inUse: [],
    switches: [],
    accounts: [
      {
        connectionId: "one",
        shortId: "one",
        email: "me@example.com",
        authorized: true,
        login: { state: "missing" },
        testStatus: "expired",
        state: "expired",
      },
    ],
  };
}
function panel(t, first, client = true) {
  const html = readFileSync(
    new URL("../../scripts/ops/omniroute-observability/panel/index.html", import.meta.url),
    "utf8"
  ).replace("const MINI_CLIENT = false;", "const MINI_CLIENT = " + client + ";");
  const view = {
    exists: true,
    loaded: true,
    updatedAt: Date.now(),
    subscribe(fn) {
      this.draw = fn;
    },
  };
  const health = { ...view };
  const writes = [];
  const dom = new JSDOM(html, {
    url: "happy-artifact://" + id + "-v1/index.html",
    runScripts: "dangerously",
    beforeParse(win) {
      win.happy = {
        status: "online",
        onStatus() {},
        debug: { log() {} },
        kv: {
          set: async (key, value) => writes.push([key, { ...value }]),
          track: (key) =>
            key === (client ? "omni-route/mini-16" : "omni-route/usage")
              ? view
              : key === "omni-route/mini-16-health"
                ? health
                : { subscribe() {} },
        },
      };
    },
  });
  t.after(() => dom.window.close());
  const send = (report, tunnel = true, age = 0) => {
    view.value = client ? { report } : report;
    view.draw();
    health.value = { tunnel, checkedAt: Date.now() - age, generatedAt: report.generatedAt };
    if (client) health.draw();
  };
  send(first);
  const root = dom.window.document.getElementById("mini");
  const click = (label) => {
    const button = [...root.querySelectorAll("button,a")].find((b) => b.textContent === label);
    assert.ok(button, label);
    button.addEventListener("click", (e) => e.preventDefault());
    button.click();
  };
  return { root, send, click, health, writes };
}
test("old reports cannot show an outage as a login failure, even on a new KV write", (t) => {
  const { root, send } = panel(t, sample(-300000));
  assert.doesNotMatch(root.textContent, /Login vencido|me@/);
  for (const field of ["lastSuccessAt", "servedAt"]) {
    const report = sample();
    report.observer[field] = sample(120000).generatedAt;
    send(report);
    assert.doesNotMatch(root.textContent, /Login vencido|me@/);
  }
  send(sample(), true, 31000);
  assert.match(root.textContent, /Sem túnel/);
  send(sample(), false);
  assert.match(root.textContent, /Sem túnel/);
  send(sample());
  assert.match(root.textContent, /Login vencido/);
  assert.equal(root.querySelector("a"), null);
});
test("publisher still shows its historic alert on a stale reading", (t) => {
  const r = sample(-300000);
  r.observer.status = "stale";
  const { root } = panel(t, r, false);
  const alert = root.ownerDocument.getElementById("login-alert");
  assert.equal(alert.hidden, false);
  assert.match(alert.textContent, /sem login/);
});
test("verification needs a new reading and the success message expires", (t) => {
  const r = sample(-60000);
  const { root, send, click } = panel(t, r);
  click("Verificar contas");
  send(r);
  assert.match(root.textContent, /Verificando/);
  send(sample(-10000));
  assert.match(root.textContent, /Contas verificadas/);
  send(sample());
  assert.doesNotMatch(root.textContent, /Contas verificadas/);
  click("Codex");
  assert.doesNotMatch(root.textContent, /Nenhum login vencido/);
  r.codexAccounts = r.accounts;
  send(r);
  assert.match(root.textContent, /Login vencido/);
  assert.equal(root.querySelector("a"), null);
});
test("tunnel verification checks listener, exact command and configured peer separately", () => {
  const expected =
    "/usr/bin/ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 127.0.0.1:20128:127.0.0.1:20128 mac-mini";
  function check({ pid = "p123\nf4", cmd = expected, ip = config.miniAddress } = {}) {
    return isMiniTunnel(
      config.miniAddress,
      (prog) =>
        ({ "/usr/sbin/lsof": pid, "/bin/ps": cmd, "/usr/bin/ssh": "hostname " + ip + "\n" })[prog]
    );
  }
  assert.equal(check(), true);
  assert.equal(check({ pid: "p123\nf4\np456\nf5" }), false);
  assert.equal(check({ cmd: expected + " other" }), false);
  assert.equal(check({ ip: "100.64.0.8" }), false);
});
test("mirror has fixed read source, local-only writes, no timestamp rebasing or replay", async () => {
  const r = sample(-400000);
  const writes = [];
  const call = async (path, value) => {
    if (!value) {
      assert.match(path, /^\/v0\/connections\/mini-16\/api\/v0\/artifacts\//);
      return r;
    }
    assert.match(path, /^\/v0\/artifacts\/a+\//);
    writes.push(value);
  };
  const poll = createMirror(config, call, () => true);
  await poll();
  await poll();
  assert.deepEqual(
    writes.filter((w) => w.report),
    [{ report: r }]
  );
  assert.equal(writes.filter((w) => w.tunnel && w.checkedAt).length, 2);
  const failed = createMirror(config, async (path, value) => {
    if (!value) throw new Error("offline");
    assert.ok(path.endsWith("-health"));
    writes.push(value);
  });
  await assert.rejects(failed(), /offline/);
  assert.deepEqual(writes.at(-1), { tunnel: false, sourceOffline: true });
  assert.throws(() => createMirror({ ...config, sourceId: "../x" }));
  assert.throws(() => createMirror({ ...config, sourceId: id }));
  assert.equal(
    isMiniTunnel(config.miniAddress, () => "p123\nf4"),
    false
  );
});

test("unpaired addresses and arbitrary peer paths cannot become endpoints", () => {
  for (const miniAddress of ["127.0.0.1", "100.128.0.1", "100.64.0.300", "100.63.0.1"]) {
    assert.throws(() => createMirror({ ...config, miniAddress }));
  }
});

test("the Claude warning is shown once even with incomplete account bindings and tab changes", (t) => {
  for (const kind of ["id", "email", "duplicate", "complete"]) {
    const r = sample();
    r.pool.authorized.push("two");
    r.accounts.push({
      ...r.accounts[0],
      connectionId: "two",
      shortId: "two",
      login: null,
      email: "other@example.com",
    });
    if (kind === "id") r.pool.authorized.push("absent");
    if (kind === "email") r.accounts[1].email = null;
    if (kind === "duplicate") r.accounts[1].email = r.accounts[0].email;
    const { root, click, send } = panel(t, r);
    const alert = root.ownerDocument.getElementById("login-alert");
    const history = root.ownerDocument.getElementById("history");
    for (let i = 0; i < 2; i++) {
      assert.equal(history.hidden, false);
      assert.equal(alert.hidden, kind === "complete");
      if (kind !== "complete") {
        assert.match(root.textContent, /Verifique os vínculos/);
        assert.match(alert.textContent, /1 conta Claude sem login/);
      }
      assert.equal(root.textContent.includes("Uma conta precisa de login"), kind === "complete");
      assert.doesNotMatch(root.textContent, /Nenhum login vencido/);
      click("Codex");
      assert.equal(history.hidden, true);
      click("Claude");
    }
    send(sample(-300000));
    assert.equal(history.hidden, true);
    assert.doesNotMatch(root.textContent, /precisa de login|sem login/);
  }
});
test("unavailable source hides accounts immediately and preserves verification timeout", (t) => {
  const { root, health, click, send } = panel(t, sample());
  click("Verificar contas");
  health.value = { tunnel: false, sourceOffline: true };
  health.draw();
  assert.doesNotMatch(root.textContent, /Sem túnel|me@|Login vencido/);
  root.ownerDocument.defaultView.Date.now = () => Date.now() + 92000;
  health.draw();
  assert.match(root.textContent, /Sem nova leitura/);
  send(sample(90000));
  assert.doesNotMatch(root.textContent, /Sem nova leitura/);
});
test("distinct Codex connections can use the same address in read mode", (t) => {
  const r = sample();
  r.codexAccounts = [r.accounts[0], { ...r.accounts[0], connectionId: "two" }];
  const { root, click } = panel(t, r);
  click("Codex");
  assert.equal(root.querySelectorAll(".identity").length, 2);
  assert.match(root.textContent, /2 · me@/);
});

test("reconnect is local, needs a protected tunnel and confirms only a newer matching active login", async (t) => {
  for (const provider of ["Claude", "Codex"]) {
    const r = sample(-60000);
    r.codexAccounts = r.accounts;
    const { click, send, health, root, writes } = panel(t, r);
    if (provider === "Codex") click(provider);
    assert.doesNotMatch(root.textContent, /Reconectar/);
    health.value.site = id + "-v1.c123";
    health.value.challenge = "fresh";
    health.draw();
    assert.doesNotMatch(root.textContent, /Reconectar/);
    health.value.site = id + "-v1";
    health.draw();
    click("Reconectar");
    assert.match(root.textContent, /Reautenticar esta conexão/);
    click("Abrir OmniRoute");
    assert.deepEqual(writes, [
      ["omni-route/mini-16-open", { challenge: "fresh", provider, id: "one" }],
    ]);
    click("Verificar no mini");
    send(r);
    assert.match(root.textContent, /Verificando/);
    const next = sample(-30000);
    next.codexAccounts = next.accounts;
    send(next);
    assert.match(root.textContent, /ainda não confirmou/);
    Object.assign(next.accounts[0], { state: "active", testStatus: "active", login: null });
    next.generatedAt = sample(-20000).generatedAt;
    send(next, false);
    assert.doesNotMatch(root.textContent, /Conta reconectada/);
    send(next);
    assert.match(root.textContent, /Conta reconectada · me@example.com/);
    send(sample(-180000));
    assert.doesNotMatch(root.textContent, /Conta reconectada|@example.com/);
  }
});
test("changed binding and timeouts cannot signal a successful login", (t) => {
  for (const timeout of [false, true]) {
    const { root, click, send, health } = panel(t, sample(-10000));
    Object.assign(health.value, { site: id + "-v1", challenge: "test" });
    health.draw();
    click("Reconectar");
    click("Abrir OmniRoute");
    const r = sample(timeout ? 602000 : 0);
    if (timeout) root.ownerDocument.defaultView.Date.now = () => Date.now() + 602000;
    else r.accounts[0].email = "someone@example.com";
    Object.assign(r.accounts[0], { login: null, state: "active", testStatus: "active" });
    send(r);
    assert.match(root.textContent, timeout ? /prazo/ : /não confere/);
    assert.doesNotMatch(root.textContent, /Conta reconectada|Abrir OmniRoute/);
  }
});
test("only the fixed provider dashboard can be opened, once, through a verified gateway", async () => {
  for (const failure of [
    "none",
    "codex",
    "legacy",
    "stale",
    "different",
    "version",
    "tunnel",
    "duplicate",
    "healthy",
    "disconnect",
    "expired",
    "invalid",
    "restart",
  ]) {
    const r = sample();
    if (failure === "codex") r.codexAccounts = r.accounts;
    const opened = [];
    let req;
    const call = async (path) =>
      path.endsWith("-open")
        ? req
        : {
            id,
            type: "html",
            status: "active",
            title: "Claude · Omni Route",
            latestVersion: req && failure === "version" ? 2 : 1,
          };
    const make = () =>
      createLauncher(
        config,
        1,
        call,
        () => failure !== "tunnel",
        async () => failure !== "legacy",
        (provider) => launchProvider(provider, (cmd, args) => opened.push([cmd, ...args]))
      );
    const act = make();
    const initial = await act(r);
    if (failure === "legacy") assert.deepEqual(initial, {});
    const provider = failure === "codex" ? "Codex" : "Claude";
    req = { challenge: initial.challenge, provider, id: "one", url: "https://example.invalid" };
    if (failure === "stale") r.observer.servedAt = sample(-200000).generatedAt;
    if (failure === "different") r.accounts[0].email = "different@example.com";
    if (failure === "healthy") r.accounts[0].login = null;
    if (failure === "duplicate") r.accounts.push({ ...r.accounts[0] });
    if (failure === "disconnect") await act(null);
    if (failure === "invalid") req.provider = "anything";
    const clock = Date.now;
    if (failure === "expired") Date.now = () => clock() + 31000;
    try {
      const current = failure === "restart" ? make() : act;
      await current(r);
      await current(r);
    } finally {
      Date.now = clock;
    }
    assert.deepEqual(
      opened,
      ["none", "codex"].includes(failure)
        ? [
            [
              "/usr/bin/open",
              "http://127.0.0.1:20128/dashboard/providers/" + provider.toLowerCase(),
            ],
          ]
        : [],
      failure
    );
  }
  assert.throws(() => launchProvider("other"));
  for (const [status, policy] of [
    [200, null],
    [503, "same-account-v1"],
    [200, "same-account-v1"],
  ]) {
    const ok = await protectedGateway(async (url, options) => {
      assert.equal(url, "http://127.0.0.1:20128/api/health/ping");
      assert.equal(options.redirect, "error");
      return { status, headers: { get: (name) => (name === "x-jc-reauth" ? policy : null) } };
    });
    assert.equal(ok, status === 200 && !!policy);
  }
});
