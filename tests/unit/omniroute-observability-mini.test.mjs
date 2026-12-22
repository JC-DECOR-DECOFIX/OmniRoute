import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import {
  createMirror,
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
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    beforeParse(win) {
      win.happy = {
        status: "online",
        onStatus() {},
        debug: { log() {} },
        kv: {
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
  return { root, send, click };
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
  assert.deepEqual(writes.at(-1), { tunnel: false });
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
