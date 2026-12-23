// Omni Route observability: tokens of the period and what they would cost at API list prices.
// Read-only. Reads only token counters and model names from `usage_history`; no credential column.
// Omni Route itself prices Claude at zero (flat-rate provider) and its built-in table does not know
// the current models, so the list prices live here, with their source and date.
//
// The amount is an estimate, never a bill: the accounts are subscriptions. It is a floor: cache
// writes are priced at the 5-minute rate, Haiku 5.5 at its short-prompt tier and OpenAI models at
// their short-context tier (up to 272k input tokens), because the records do not say which applied.

export const PRICES_AS_OF = "2026-12-15";
export const PRICE_SOURCES = {
  claude: "https://platform.claude.com/docs/en/about-claude/pricing",
  codex: "https://developers.openai.com/api/docs/pricing",
};

// US$ per million tokens: input without cache, output (reasoning included), cache read, cache write.
export const PRICES = {
  claude: {
    "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
    "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
    "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    "claude-haiku-4-5-20251001": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  },
  codex: {
    "gpt-6.2-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
    "gpt-6.3-astra": { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 0 },
    "gpt-5.6-sol": { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 },
  },
};

const LABELS = {
  "claude-opus-5-6": "Opus 5.6",
  "claude-opus-5-5": "Opus 5.5",
  "claude-sonnet-5-5": "Sonnet 5.5",
  "claude-fable-5-2": "Fable 5.2",
  "claude-sonnet-5": "Sonnet 5",
  "claude-haiku-5-5": "Haiku 5.5",
  "claude-haiku-4-5-20251001": "Haiku 4.5",
  "gpt-6.2-sol": "GPT-6.2 Sol",
  "gpt-6.3-astra": "GPT-6.3 Astra",
  "gpt-5.6-sol": "GPT-5.6 Sol",
};

export const PERIODS = ["today", "week", "month"];
const PROVIDERS = Object.keys(PRICES);
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const PART_KEYS = ["cacheRead", "cacheWrite", "output", "input"];
const MAX_MODELS = 12;
const DAY_MS = 24 * 60 * 60_000;

/** Offset of `timeZone` from UTC at `ms`, in ms (negative west of Greenwich). */
function zoneOffsetMs(ms, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
    .formatToParts(new Date(ms))
    .find((p) => p.type === "timeZoneName")?.value;
  const m = /GMT([+-])(\d{2}):?(\d{2})?/.exec(parts ?? "");
  if (!m) return 0;
  const sign = m[1] === "-" ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3] ?? 0)) * 60_000;
}

/** Local calendar date (y, m, d) of `ms` in `timeZone`. */
function localDate(ms, timeZone) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(new Date(ms))
      .map((x) => [x.type, x.value])
  );
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day) };
}

/** UTC ms of local midnight of the given local date in `timeZone`. */
function localMidnight({ y, m, d }, timeZone) {
  const guess = Date.UTC(y, m - 1, d);
  return guess - zoneOffsetMs(guess, timeZone);
}

/** Start of each period at `now`: today, the last 7 local days (today included), this month. */
export function periodStarts(now, timeZone) {
  const today = localDate(now, timeZone);
  const startToday = localMidnight(today, timeZone);
  const weekDate = localDate(startToday - 6 * DAY_MS + 12 * 60 * 60_000, timeZone);
  return {
    today: startToday,
    week: localMidnight(weekDate, timeZone),
    month: localMidnight({ y: today.y, m: today.m, d: 1 }, timeZone),
  };
}

const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

function priceOf(provider, model) {
  return PRICES[provider]?.[model] ?? null;
}

/** Dollar parts of one model's tokens at list price, or null when the model has no list price. */
export function costParts(price, tokens) {
  if (!price) return null;
  return {
    input: (tokens.input * price.input) / 1e6,
    output: (tokens.output * price.output) / 1e6,
    cacheRead: (tokens.cacheRead * price.cacheRead) / 1e6,
    cacheWrite: (tokens.cacheWrite * price.cacheWrite) / 1e6,
  };
}

const round2 = (v) => Math.round(v * 100) / 100;
const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);

/**
 * Tokens and list-price value per period and model. `fx` is `{ rate, date, source }` (BRL per USD)
 * or null; without it the report carries dollars only.
 */
export function buildConsumption(db, { now = Date.now(), timeZone = "America/Sao_Paulo", fx = null } = {}) {
  const starts = periodStarts(now, timeZone);
  const iso = (ms) => new Date(ms).toISOString();
  const cols = PERIODS.map(
    (p) => `
      SUM(CASE WHEN timestamp >= :${p} THEN 1 ELSE 0 END) AS ${p}_req,
      SUM(CASE WHEN timestamp >= :${p} THEN tokens_input ELSE 0 END) AS ${p}_in,
      SUM(CASE WHEN timestamp >= :${p} THEN tokens_output ELSE 0 END) AS ${p}_out,
      SUM(CASE WHEN timestamp >= :${p} THEN tokens_cache_read ELSE 0 END) AS ${p}_cr,
      SUM(CASE WHEN timestamp >= :${p} THEN tokens_cache_creation ELSE 0 END) AS ${p}_cw`
  ).join(",");
  // Successful requests only; timestamps are ISO 8601 in UTC, so text order is time order.
  const rows = db
    .prepare(
      `SELECT provider, model, ${cols}
         FROM usage_history
        WHERE timestamp >= :month AND success = 1
          AND provider IN (${PROVIDERS.map((p) => `'${p}'`).join(", ")})
        GROUP BY provider, model`
    )
    .all({ today: iso(starts.today), week: iso(starts.week), month: iso(starts.month) });

  const periods = {};
  for (const period of PERIODS) {
    const models = [];
    const unpriced = { requests: 0, tokens: 0 };
    for (const row of rows) {
      const requests = n(row[`${period}_req`]);
      if (!requests || typeof row.model !== "string" || !MODEL_RE.test(row.model)) continue;
      const cacheRead = n(row[`${period}_cr`]);
      const cacheWrite = n(row[`${period}_cw`]);
      // tokens_input already holds the cached tokens, read and written.
      const tokens = {
        input: Math.max(0, n(row[`${period}_in`]) - cacheRead - cacheWrite),
        output: n(row[`${period}_out`]),
        cacheRead,
        cacheWrite,
      };
      const parts = costParts(priceOf(row.provider, row.model), tokens);
      if (!parts) {
        unpriced.requests += requests;
        unpriced.tokens += sum(tokens);
        continue;
      }
      models.push({
        provider: row.provider,
        model: row.model,
        label: LABELS[row.model] ?? row.model,
        requests,
        tokens: sum(tokens),
        usd: sum(parts),
        parts,
      });
    }
    models.sort((a, b) => b.usd - a.usd || b.tokens - a.tokens);
    const parts = Object.fromEntries(PART_KEYS.map((k) => [k, models.reduce((a, m) => a + m.parts[k], 0)]));
    const usd = sum(parts);
    const kept = models.slice(0, MAX_MODELS);
    const rest = models.slice(MAX_MODELS);
    const out = (v) => ({ usd: round2(v), brl: fx ? round2(v * fx.rate) : null });
    periods[period] = {
      from: iso(starts[period]),
      requests: models.reduce((a, m) => a + m.requests, 0),
      tokens: models.reduce((a, m) => a + m.tokens, 0),
      ...out(usd),
      parts: Object.fromEntries(PART_KEYS.map((k) => [k, out(parts[k])])),
      models: kept.map((m) => ({
        model: m.model,
        label: m.label,
        provider: m.provider,
        requests: m.requests,
        tokens: m.tokens,
        ...out(m.usd),
      })),
      otherModels: rest.length
        ? { count: rest.length, requests: rest.reduce((a, m) => a + m.requests, 0), ...out(sum(rest.map((m) => m.usd))) }
        : null,
      unpriced: unpriced.requests ? unpriced : null,
    };
  }
  return {
    generatedAt: iso(now),
    timeZone,
    basis: "list-price-estimate",
    prices: { asOf: PRICES_AS_OF, sources: PRICE_SOURCES, cacheWrite: "5m", openaiContext: "short" },
    fx: fx ? { currency: "BRL", rate: fx.rate, date: fx.date, source: fx.source } : null,
    periods,
  };
}

/** Recomputes at most once per `intervalMs`; between runs the last result is reused. */
export function createConsumptionReader({ intervalMs = 60_000, timeZone, fx = () => null } = {}) {
  let last = null;
  let lastAt = -Infinity;
  return (db, now) => {
    const rate = fx();
    // A new rate (first fetch, next bulletin) is shown at once, not after the interval.
    const sameRate = (last?.fx?.rate ?? null) === (rate?.rate ?? null) && (last?.fx?.date ?? null) === (rate?.date ?? null);
    if (last && sameRate && now - lastAt < intervalMs) return last;
    last = buildConsumption(db, { now, timeZone, fx: rate });
    lastAt = now;
    return last;
  };
}

// --- PTAX (Banco Central do Brasil), selling rate, the latest bulletin of the last 7 days ------

export const PTAX_SOURCE = "bcb-ptax-venda";
const PTAX_URL =
  "https://olinda.bcb.gov.br/olinda/servico/PTAX/versao/v1/odata/CotacaoDolarPeriodo(dataInicial=@dataInicial,dataFinalCotacao=@dataFinalCotacao)";
const FX_REFRESH_MS = 6 * 60 * 60_000;
const FX_RETRY_MS = 15 * 60_000;
const FX_TIMEOUT_MS = 10_000;

const bcbDate = (ms) => {
  const d = new Date(ms);
  return `'${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}-${d.getUTCFullYear()}'`;
};

export function ptaxUrl(now) {
  const params = new URLSearchParams({
    "@dataInicial": bcbDate(now - 7 * DAY_MS),
    "@dataFinalCotacao": bcbDate(now),
    $format: "json",
    $select: "cotacaoVenda,dataHoraCotacao",
  });
  return `${PTAX_URL}?${params}`;
}

/** The latest selling rate of a PTAX answer, or null when it holds none that makes sense. */
export function parsePtax(body) {
  const list = Array.isArray(body?.value) ? body.value : [];
  let best = null;
  for (const item of list) {
    const rate = item?.cotacaoVenda;
    const at = typeof item?.dataHoraCotacao === "string" ? item.dataHoraCotacao : null;
    if (!Number.isFinite(rate) || rate <= 1 || rate >= 20 || !at || !/^\d{4}-\d{2}-\d{2}/.test(at)) continue;
    if (!best || at > best.at) best = { rate, at };
  }
  return best ? { rate: best.rate, date: best.at.slice(0, 10), source: PTAX_SOURCE } : null;
}

/**
 * Keeps the PTAX rate: read from `load()` at start, fetched again every 6 h (15 min after a
 * failure), saved with `save()`. A failed fetch keeps the last rate it had.
 */
export function createFxSource({ fetchJson, load = () => null, save = () => {}, now = Date.now, log = () => {} }) {
  let current = null;
  try {
    const saved = load();
    if (saved && Number.isFinite(saved.rate) && typeof saved.date === "string") {
      current = { rate: saved.rate, date: saved.date, source: PTAX_SOURCE, fetchedAt: saved.fetchedAt ?? 0 };
    }
  } catch {
    // No saved rate.
  }
  let nextAt = current ? current.fetchedAt + FX_REFRESH_MS : 0;
  let running = false;
  async function tick() {
    const at = now();
    if (running || at < nextAt) return;
    running = true;
    try {
      const rate = parsePtax(await fetchJson(ptaxUrl(at), FX_TIMEOUT_MS));
      if (!rate) throw new Error("PTAX answer without a rate");
      current = { ...rate, fetchedAt: at };
      nextAt = at + FX_REFRESH_MS;
      try {
        save(current);
      } catch {
        log("fx state not saved");
      }
    } catch (error) {
      nextAt = at + FX_RETRY_MS;
      log(`fx fetch failed: ${error instanceof Error ? error.message.slice(0, 120) : "error"}`);
    } finally {
      running = false;
    }
  }
  return {
    tick,
    current: () => (current ? { rate: current.rate, date: current.date, source: current.source } : null),
  };
}

/** GET a JSON document over HTTPS with a deadline. */
export async function fetchJson(url, timeoutMs) {
  const answer = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
  if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
  return answer.json();
}
