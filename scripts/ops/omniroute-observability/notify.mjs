// The push notice for a Claude account without login (approved mock, 2026-12-14): one message
// when an authorized account loses its login, one when it comes back, nothing in between. The
// channel is chosen in the config; the default, "none", only writes a line to the log.
//
// The "imessage" adapter sends through Messages with osascript. It stays off until the config
// names it: it needs the Automation permission for Messages, which this service never asks for.
import { execFile } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { clock, leftText, loginMissing, opusOf, time } from "./card.mjs";

export const CHANNELS = ["none", "imessage"];
const RELOGIN = "Refaça o login no Mac: Omni Route › Provedores › Claude › Reautenticar.";
// A failed send is tried again after this pause, not on every poll.
const RETRY_MS = 5 * 60_000;
const STATE_FILE = "notify-state.json";
// A phone number in international form or an e-mail address, as Messages takes them. It never
// starts with "-", so osascript cannot read it as an option.
const RECIPIENT = /^(?:\+\d{8,15}|[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@[A-Za-z0-9.-]{1,190})$/;

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v) => (typeof v === "string" && v ? v : null);

/** The notify settings with their defaults; the config block is optional and off by default. */
export function notifySettings(config, configPath) {
  const block = config.notify ?? {};
  if (!isObj(block)) throw new Error("config.notify must be an object");
  const channel = block.channel ?? "none";
  if (!CHANNELS.includes(channel)) {
    throw new Error(`config.notify.channel must be one of ${CHANNELS.join(", ")}`);
  }
  const to = block.to ?? null;
  if (channel === "imessage" && !(typeof to === "string" && RECIPIENT.test(to))) {
    throw new Error("config.notify.to must be a phone (+55…) or an e-mail for iMessage");
  }
  const stateFile = block.stateFile ?? join(dirname(configPath), STATE_FILE);
  if (typeof stateFile !== "string" || !isAbsolute(stateFile)) {
    throw new Error("config.notify.stateFile must be an absolute path");
  }
  return { channel, to: channel === "imessage" ? to : null, stateFile };
}

/** A report worth acting on: complete, and read in the last polls when it carries an observer. */
function usable(report) {
  if (!isObj(report) || report.schema !== "omni-route-usage/v1") return false;
  if (!Array.isArray(report.accounts) || !isObj(report.pool)) return false;
  return !isObj(report.observer) || report.observer.status === "fresh";
}

/**
 * What to send for this report, given the accounts already announced as down (connectionId →
 * {email}). Only authorized accounts count. `drop` lists the announced accounts that left the
 * pool: they are forgotten without a message.
 */
export function loginNotices(report, down, { timeZone, now }) {
  const fmt = clock(timeZone)(now);
  const opus = opusOf(report);
  const left = opus ? ` ${leftText(opus)}.` : "";
  const pool = new Map(
    report.accounts.filter((a) => a.authorized === true).map((a) => [a.connectionId, a])
  );
  const send = [];
  for (const account of pool.values()) {
    if (!loginMissing(account) || down[account.connectionId]) continue;
    const since = time(account.login.since);
    const name = str(account.email) || str(account.shortId) || "conta";
    send.push({
      kind: "down",
      connectionId: account.connectionId,
      email: name,
      title: `Conta Claude sem login: ${name}`,
      body: `${since ? `Desde ${fmt.near(since)}.` : "Login vencido."}${left} ${RELOGIN}`,
    });
  }
  const drop = [];
  for (const [id, entry] of Object.entries(down)) {
    const account = pool.get(id);
    if (!account) drop.push(id);
    else if (!loginMissing(account)) {
      const name = str(account.email) || str(entry?.email) || "conta";
      send.push({
        kind: "up",
        connectionId: id,
        email: name,
        title: `Conta Claude de volta: ${name}`,
        body: opus ? `${leftText(opus)}.` : "Login refeito.",
      });
    }
  }
  return {
    send: send.map(({ kind, connectionId, title, body }) => ({ kind, connectionId, title, body })),
    names: new Map(send.map((m) => [m.connectionId, m.email])),
    drop,
  };
}

/**
 * The notifier: call it with each report. The state (accounts announced as down, and the channel
 * it was announced on) is loaded once and saved after each change, so a restart neither repeats
 * nor loses a message. A state saved for another channel starts over, so a channel chosen during
 * an outage still hears of it.
 */
export function createLoginNotifier({
  channel,
  send,
  load,
  save,
  timeZone,
  now = Date.now,
  log = () => {},
}) {
  let state = null;
  const failedAt = new Map();
  let lastFailure = null;

  function current() {
    if (state) return state;
    let saved = null;
    try {
      saved = load();
    } catch {
      saved = null;
    }
    state =
      isObj(saved) && saved.channel === channel && isObj(saved.down)
        ? { channel, down: { ...saved.down } }
        : { channel, down: {} };
    return state;
  }

  return async function notify(report) {
    if (!usable(report)) return;
    const s = current();
    const at = now();
    const { send: messages, names, drop } = loginNotices(report, s.down, { timeZone, now: at });
    let changed = false;
    for (const id of drop) {
      delete s.down[id];
      failedAt.delete(`down:${id}`);
      failedAt.delete(`up:${id}`);
      changed = true;
    }
    for (const message of messages) {
      const key = `${message.kind}:${message.connectionId}`;
      const failed = failedAt.get(key);
      if (failed !== undefined && at - failed < RETRY_MS) continue;
      try {
        await send(message);
        failedAt.delete(key);
        if (message.kind === "down")
          s.down[message.connectionId] = { email: names.get(message.connectionId) };
        else delete s.down[message.connectionId];
        changed = true;
        if (lastFailure) log("login notice recovered");
        lastFailure = null;
      } catch (error) {
        failedAt.set(key, at);
        // The reason only: the message names an account and the error may echo it.
        const reason = error?.code ? String(error.code) : "send failed";
        if (reason !== lastFailure) log(`login notice failed on ${channel}: ${reason}`);
        lastFailure = reason;
      }
    }
    if (changed) {
      try {
        save(s);
      } catch {
        log("login notice state could not be saved");
      }
    }
  };
}

/** The state file: private to this user, replaced in one step. */
export function fileStore(path) {
  return {
    load: () => JSON.parse(readFileSync(path, "utf8")),
    save: (value) => {
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
      renameSync(tmp, path);
    },
  };
}

// The recipient and the text arrive as arguments of the run handler, never inside the script.
const IMESSAGE_SCRIPT = [
  "on run argv",
  'tell application "Messages"',
  "set svc to 1st account whose service type = iMessage",
  "send (item 2 of argv) to participant (item 1 of argv) of svc",
  "end tell",
  "end run",
].join("\n");

export function imessageArgs(to, text) {
  return ["-e", IMESSAGE_SCRIPT, to, text];
}

/** The sender of a channel: "none" writes the notice to the log, "imessage" sends it. */
export function channelSender({ channel, to }, { log = () => {}, run = execFile } = {}) {
  if (channel === "imessage") {
    return (message) =>
      new Promise((resolve, reject) => {
        run(
          "osascript",
          imessageArgs(to, `${message.title}\n${message.body}`),
          { timeout: 20_000 },
          (error) => (error ? reject(error) : resolve())
        );
      });
  }
  return async (message) => log(`login notice (channel none): ${message.title}. ${message.body}`);
}
