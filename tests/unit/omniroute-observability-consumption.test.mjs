// Consumption of the period at API list price, in reais with the PTAX: the report section, the
// exchange-rate source, the config block and the panel texts of the approved mock (2026-12-15).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  PRICES,
  buildConsumption,
  costParts,
  createConsumptionReader,
  createFxSource,
  parsePtax,
  periodStarts,
  ptaxUrl,
} from "../../scripts/ops/omniroute-observability/consumption.mjs";
import {
  consumptionSettings,
  loadConfig,
  sqliteReader,
} from "../../scripts/ops/omniroute-observability/server.mjs";

// 15/12/2026 20:24 in São Paulo (UTC−3).
const NOW = Date.parse("2026-12-15T23:24:00.000Z");
const FX = { rate: 5.7868, date: "2026-12-15", source: "bcb-ptax-venda" };
const SECRET = "sk-ant-oat01-SECRETSECRETSECRET";

function fixture(rows = []) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE usage_history (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT, model TEXT,
      connection_id TEXT, api_key_id TEXT, api_key_name TEXT, tokens_input INTEGER,
      tokens_output INTEGER, tokens_cache_read INTEGER, tokens_cache_creation INTEGER,
      tokens_reasoning INTEGER, success INTEGER, timestamp TEXT);
    CREATE TABLE provider_connections (id TEXT PRIMARY KEY, provider TEXT, email TEXT, name TEXT,
      display_name TEXT, priority INTEGER, is_active INTEGER, test_status TEXT,
      rate_limited_until TEXT, last_error_type TEXT, access_token TEXT, refresh_token TEXT,
      id_token TEXT, api_key TEXT, provider_specific_data TEXT);
    CREATE TABLE call_logs (id TEXT PRIMARY KEY, timestamp TEXT, status INTEGER, model TEXT,
      requested_model TEXT, provider TEXT, account TEXT, connection_id TEXT, error_type TEXT,
      error_summary TEXT, correlation_id TEXT, request_type TEXT, api_key_id TEXT);
    CREATE TABLE key_value (namespace TEXT, key TEXT, value TEXT, PRIMARY KEY (namespace, key));
    CREATE TABLE quota_snapshots (id INTEGER PRIMARY KEY, provider TEXT, connection_id TEXT,
      window_key TEXT, remaining_percentage REAL, is_exhausted INTEGER, next_reset_at TEXT,
      window_duration_ms INTEGER, raw_data TEXT, created_at TEXT);
  `);
  const insert = db.prepare(
    `INSERT INTO usage_history (provider, model, api_key_name, tokens_input, tokens_output,
       tokens_cache_read, tokens_cache_creation, success, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const r of rows) {
    insert.run(r.provider ?? "claude", r.model ?? "claude-opus-5-5", SECRET, r.in ?? 0, r.out ?? 0,
      r.cr ?? 0, r.cw ?? 0, r.ok ?? 1, r.at);
  }
  return db;
}

// One million tokens of each kind on Opus 5.5: input 0 (all cached), so the cost is the parts.
const OPUS = { in: 2_000_000, cr: 1_000_000, cw: 1_000_000, out: 1_000_000 };

test("periods start at local midnight in São Paulo: today, the last 7 days, the month", () => {
  const s = periodStarts(NOW, "America/Sao_Paulo");
  assert.equal(new Date(s.today).toISOString(), "2026-12-15T03:00:00.000Z");
  assert.equal(new Date(s.week).toISOString(), "2026-12-09T03:00:00.000Z");
  assert.equal(new Date(s.month).toISOString(), "2026-12-01T03:00:00.000Z");
  // A zone that changes its offset inside the week still cuts at its own midnight.
  const ny = periodStarts(Date.parse("2026-03-10T12:00:00Z"), "America/New_York");
  assert.equal(new Date(ny.today).toISOString(), "2026-03-10T04:00:00.000Z");
  assert.equal(new Date(ny.week).toISOString(), "2026-03-04T05:00:00.000Z");
});

test("tokens_input already holds the cache: input without cache is what is left", () => {
  const db = fixture([{ ...OPUS, at: "2026-12-15T12:00:00.000Z" }]);
  const today = buildConsumption(db, { now: NOW, fx: FX }).periods.today;
  // 1M cache read × 0,20 + 1M cache write × 5 + 1M output × 20 + 0 input.
  assert.deepEqual(
    Object.fromEntries(Object.entries(today.parts).map(([k, v]) => [k, v.usd])),
    { cacheRead: 0.2, cacheWrite: 5, output: 20, input: 0 }
  );
  assert.equal(today.usd, 25.2);
  assert.equal(today.brl, Math.round(25.2 * 5.7868 * 100) / 100);
  assert.equal(today.tokens, 3_000_000);
  assert.equal(today.models[0].label, "Opus 5.5");
});

test("Opus 5.6 is priced as Opus 5.5 and shown under its own name", () => {
  const db = fixture([{ ...OPUS, model: "claude-opus-5-6", at: "2026-12-15T12:00:00.000Z" }]);
  const today = buildConsumption(db, { now: NOW, fx: FX }).periods.today;
  assert.equal(today.usd, 25.2);
  assert.equal(today.unpriced, null);
  assert.equal(today.models[0].label, "Opus 5.6");
});

test("each request counts in every period it falls in; failures and other providers never", () => {
  const db = fixture([
    { ...OPUS, at: "2026-12-15T03:00:00.000Z" }, // today, first instant
    { ...OPUS, at: "2026-12-15T02:59:59.999Z" }, // yesterday evening in São Paulo
    { ...OPUS, at: "2026-12-09T03:00:00.000Z" }, // first day of the week
    { ...OPUS, at: "2026-12-01T02:00:00.000Z" }, // still November in São Paulo
    { ...OPUS, at: "2026-12-15T12:00:00.000Z", ok: 0 },
    { ...OPUS, at: "2026-12-15T12:00:00.000Z", provider: "kimi-coding" },
  ]);
  const { periods } = buildConsumption(db, { now: NOW });
  assert.deepEqual([periods.today.requests, periods.week.requests, periods.month.requests], [1, 3, 3]);
});

test("a model without a list price stays out of the total and is counted apart", () => {
  const db = fixture([
    { ...OPUS, at: "2026-12-15T12:00:00.000Z" },
    { ...OPUS, model: "claude-fable-5-1", at: "2026-12-15T12:00:00.000Z" },
  ]);
  const today = buildConsumption(db, { now: NOW }).periods.today;
  assert.equal(today.usd, 25.2);
  assert.deepEqual(today.unpriced, { requests: 1, tokens: 3_000_000 });
  assert.deepEqual(today.models.map((m) => m.model), ["claude-opus-5-5"]);
});

test("without a rate the section is in dollars only", () => {
  const db = fixture([{ ...OPUS, at: "2026-12-15T12:00:00.000Z" }]);
  const c = buildConsumption(db, { now: NOW, fx: null });
  assert.equal(c.fx, null);
  assert.equal(c.periods.today.brl, null);
  assert.equal(c.periods.today.models[0].brl, null);
  assert.equal(c.periods.today.usd, 25.2);
});

test("models are ordered by value; OpenAI has no cache-write price", () => {
  const db = fixture([
    { model: "gpt-6.2-sol", provider: "codex", in: 1_000_000, out: 1_000_000, at: "2026-12-15T12:00:00.000Z" },
    { model: "claude-sonnet-5-5", in: 1_000_000, at: "2026-12-15T12:00:00.000Z" },
  ]);
  const models = buildConsumption(db, { now: NOW }).periods.today.models;
  assert.deepEqual(models.map((m) => [m.label, m.usd]), [["GPT-6.2 Sol", 12], ["Sonnet 5.5", 2]]);
  assert.deepEqual(costParts(PRICES.codex["gpt-6.2-sol"], { input: 0, output: 0, cacheRead: 0, cacheWrite: 1e6 }).cacheWrite, 0);
});

test("the query reads only counters and names, never a credential or key column", () => {
  const db = fixture([{ ...OPUS, at: "2026-12-15T12:00:00.000Z" }]);
  const seen = [];
  const spy = { prepare: (sql) => (seen.push(sql), db.prepare(sql)) };
  const out = JSON.stringify(buildConsumption(spy, { now: NOW }));
  const text = seen.join(" ");
  for (const col of ["api_key", "access_token", "refresh_token", "connection_id", "*"]) assert.ok(!text.includes(col), col);
  assert.ok(!out.includes(SECRET));
});

test("the reader reuses its result inside the interval but takes a new rate at once", () => {
  const db = fixture([{ ...OPUS, at: "2026-12-15T12:00:00.000Z" }]);
  let rate = null;
  const read = createConsumptionReader({ intervalMs: 60_000, fx: () => rate });
  const first = read(db, NOW);
  assert.equal(read(db, NOW + 30_000), first);
  rate = FX;
  const second = read(db, NOW + 31_000);
  assert.notEqual(second, first);
  assert.equal(second.fx.rate, 5.7868);
  assert.equal(read(db, NOW + 40_000), second);
  assert.notEqual(read(db, NOW + 92_000), second);
});

test("PTAX: the latest selling rate of the answer; nonsense is refused", () => {
  assert.deepEqual(
    parsePtax({ value: [
      { cotacaoVenda: 5.7407, dataHoraCotacao: "2026-12-11 13:05:21.111" },
      { cotacaoVenda: 5.7868, dataHoraCotacao: "2026-12-15 13:04:10.123" },
      { cotacaoVenda: 5.7686, dataHoraCotacao: "2026-12-14 13:02:00.000" },
    ] }),
    { rate: 5.7868, date: "2026-12-15", source: "bcb-ptax-venda" }
  );
  assert.equal(parsePtax({ value: [] }), null);
  assert.equal(parsePtax({ value: [{ cotacaoVenda: 57868, dataHoraCotacao: "2026-12-15 13:04" }] }), null);
  assert.equal(parsePtax({ value: [{ cotacaoVenda: "5.78", dataHoraCotacao: "2026-12-15 13:04" }] }), null);
  assert.equal(parsePtax(null), null);
  const url = new URL(ptaxUrl(NOW));
  assert.equal(url.host, "olinda.bcb.gov.br");
  assert.equal(url.searchParams.get("@dataFinalCotacao"), "'12-15-2026'");
  assert.equal(url.searchParams.get("@dataInicial"), "'12-08-2026'");
});

test("fx source: saved rate at start, fetch every 6 h, a failure keeps the last rate", async () => {
  let clock = NOW;
  const saved = [];
  let answer = { value: [{ cotacaoVenda: 5.8, dataHoraCotacao: "2026-12-16 13:00:00.000" }] };
  let calls = 0;
  const fx = createFxSource({
    fetchJson: async () => {
      calls += 1;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    load: () => ({ ...FX, fetchedAt: NOW - 60_000 }),
    save: (v) => saved.push(v),
    now: () => clock,
  });
  assert.deepEqual(fx.current(), FX);
  await fx.tick();
  assert.equal(calls, 0, "a fresh saved rate is not fetched again");
  clock = NOW + 6 * 60 * 60_000;
  await fx.tick();
  assert.equal(calls, 1);
  assert.equal(fx.current().rate, 5.8);
  assert.equal(saved.at(-1).rate, 5.8);
  clock += 6 * 60 * 60_000;
  answer = new Error("down");
  await fx.tick();
  assert.equal(fx.current().rate, 5.8, "failure keeps the rate");
  await fx.tick();
  assert.equal(calls, 2, "retried only after 15 min");
  clock += 15 * 60_000;
  await fx.tick();
  assert.equal(calls, 3);
});

test("fx source: nothing saved and nothing fetched yet is no rate", () => {
  const fx = createFxSource({ fetchJson: async () => ({}), load: () => { throw new Error("none"); } });
  assert.equal(fx.current(), null);
});

test("config: the consumption block is optional, validated, and defaults to São Paulo with PTAX", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omni-consumo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = { dbPath: "/x/storage.sqlite", tokenFile: "/x/token" };
  const path = join(dir, "config.json");
  assert.equal(consumptionSettings(base, path), null);
  assert.deepEqual(consumptionSettings({ ...base, consumption: {} }, path), {
    timeZone: "America/Sao_Paulo", intervalMs: 60_000, fx: true, fxStateFile: join(dir, "fx-state.json"),
  });
  assert.throws(() => consumptionSettings({ ...base, consumption: { timeZone: "Mars/Base" } }, path), /IANA/);
  assert.throws(() => consumptionSettings({ ...base, consumption: { intervalMs: 10 } }, path), /intervalMs/);
  assert.throws(() => consumptionSettings({ ...base, consumption: { fx: "yes" } }, path), /fx/);
  assert.throws(() => consumptionSettings({ ...base, consumption: { fxStateFile: "rel.json" } }, path), /absolute/);
  assert.throws(() => consumptionSettings({ ...base, consumption: [] }, path), /object/);
  writeFileSync(path, JSON.stringify({ ...base, consumption: { fx: false } }));
  chmodSync(path, 0o600);
  assert.equal(loadConfig(path).consumption.fx, false);
  writeFileSync(path, JSON.stringify({ ...base, consumption: { timeZone: 3 } }));
  assert.throws(() => loadConfig(path), /IANA/);
});

test("reader: the report carries the section; a failing section never takes the report down", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omni-consumo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "storage.sqlite");
  const db = fixture([{ ...OPUS, at: "2026-12-15T12:00:00.000Z" }]);
  db.exec(`VACUUM INTO '${dbPath}'`);
  db.close();
  const ok = sqliteReader({ dbPath, authorized: [], gateway: {}, consumption: createConsumptionReader({ fx: () => FX }) })(NOW);
  assert.equal(ok.schema, "omni-route-usage/v1");
  assert.equal(ok.consumption.periods.today.usd, 25.2);
  const broken = sqliteReader({ dbPath, authorized: [], gateway: {}, consumption: () => { throw new Error("no such table"); } })(NOW);
  assert.equal(broken.schema, "omni-route-usage/v1");
  assert.deepEqual(broken.consumption, { error: "read_failed" });
  const off = sqliteReader({ dbPath, authorized: [], gateway: {} })(NOW);
  assert.equal("consumption" in off, false);
});

test("panel: the section and texts of the approved mock, at the end above the footer", () => {
  const html = readFileSync(new URL("../../scripts/ops/omniroute-observability/panel/index.html", import.meta.url), "utf8");
  const use = html.indexOf('id="use"');
  assert.ok(use > html.indexOf("Alternâncias") && use < html.indexOf('<div class="foot">'));
  for (const text of [
    "Consumo em preço de API",
    ">Hoje<", ">7 dias<", ">Mês<",
    "Para onde vai o valor",
    "Quanto esses tokens custariam na API pelo preço de lista. Não é cobrança: as contas Claude e GPT são assinatura. Cache gravado pelo preço de 5 min e GPT na faixa até 272 mil tokens, então o valor é o mínimo.",
    "consumo em R$: tokens do Omni Route × preço de lista da Anthropic e da OpenAI × PTAX de venda do Banco Central do dia · ",
    '"Cache lido"', '"Cache gravado"', '"Saída"', '"Entrada"',
    "US$ 1 = R$ ",
  ]) assert.ok(html.includes(text), text);
  // Built with textContent only: no report value is ever parsed as HTML.
  const script = html.slice(html.indexOf("function drawConsumption"), html.indexOf("const view = happy.kv.track(KEY);"));
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(script));
  // A malformed section is caught and hidden; the rest of the panel still draws.
  assert.match(html, /try \{ drawConsumption\(r\); \} catch/);
});

test("panel: a theme variable the app does not provide never falls back to a fixed color", () => {
  const html = readFileSync(new URL("../../scripts/ops/omniroute-observability/panel/index.html", import.meta.url), "utf8");
  // What Happy documents for artifact pages (docs/recipe/artifact-apps.md). Any other --happy-*
  // always takes its fallback, so a fixed color there is right in only one of the two themes.
  const provided = new Set(["text", "muted", "faint", "border", "surface", "accent", "added", "removed"]);
  const fixed = [...html.matchAll(/var\(--happy-([a-z-]+),\s*(?:#|rgb|white|black)/g)].map((m) => m[1]);
  assert.deepEqual(fixed.filter((name) => !provided.has(name)), []);
  // The selected period: white in light as in the mock, a lighter tone under light text in dark.
  assert.match(html, /\.seg button\[aria-pressed="true"\] \{[^}]*background: light-dark\(#fff, color-mix\(in srgb, var\(--happy-text\)/);
});

test("publish-panel runs from a path with spaces and accents, as a dry run by default", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const { cpSync, mkdirSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "omni painel ção "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = new URL("../../scripts/ops/omniroute-observability/", import.meta.url);
  const dst = join(dir, "obs");
  mkdirSync(dst);
  cpSync(src, dst, { recursive: true });
  // A config without the happy block: the entry runs and refuses with a clear message.
  const cfg = join(dir, "config.json");
  writeFileSync(cfg, JSON.stringify({ dbPath: "/x/storage.sqlite", tokenFile: "/x/token" }));
  chmodSync(cfg, 0o600);
  const run = spawnSync(process.execPath, [join(dst, "publish-panel.mjs"), cfg], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /publish failed: config.happy is incomplete/);
});
