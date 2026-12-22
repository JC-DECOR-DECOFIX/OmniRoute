// Local Happy client only. No database, callback listener or provider credentials.
// Read the paired mini's existing publisher. Never proxy operations from the web view.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { isIPv4 } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { exchange, readPrivateFile } from "./server.mjs";
import { publishPanel } from "./publish-panel.mjs";

const root = join(homedir(), ".happy", "agent");
const socketPath = join(root, "server.sock");
const tokenFile = join(root, "token");
const target = (id) => "/v0/artifacts/" + id + "/api/v1/kv/entry?key=omni-route%2Fmini-16";
const tunnel =
  "/usr/bin/ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 127.0.0.1:20128:127.0.0.1:20128 mac-mini";

export function isMiniTunnel(address, run = execFileSync) {
  const options = { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] };
  try {
    const pid = run(
      "/usr/sbin/lsof",
      ["-nP", "-a", "-iTCP@127.0.0.1:20128", "-sTCP:LISTEN", "-Fp"],
      options
    ).trim();
    if (!/^p\d+\nf\d+$/.test(pid)) return false;
    const args = run(
      "/bin/ps",
      ["-ww", "-p", pid.split("\n")[0].slice(1), "-o", "command="],
      options
    );
    return (
      args.trim() === tunnel &&
      run("/usr/bin/ssh", ["-G", "mac-mini"], options)
        .split("\n")
        .includes("hostname " + address)
    );
  } catch {
    return false;
  }
}

async function request(path, value) {
  const token = readPrivateFile(tokenFile).trim();
  if (!token) throw new Error("Missing daemon credential");
  const headers = { authorization: "Bearer " + token };
  const body = value && JSON.stringify({ value, writeId: randomUUID() });
  if (body) {
    headers["content-type"] = "application/json";
    headers["content-length"] = Buffer.byteLength(body);
  }
  const reply = await exchange({
    options: { socketPath, path, headers, method: body ? "PUT" : "GET" },
    body,
    deadlineMs: 10000,
    label: "mini client",
  });
  if (!body && path.endsWith("-open") && reply.status === 404) return null;
  if (reply.status < 200 || reply.status >= 300) throw new Error("Happy unavailable");
  if (body) return null;
  const result = JSON.parse(reply.text);
  if (!path.includes("/api/v1/kv/")) return result.artifact;
  return result.entry?.value;
}

function checkTarget({ artifactId, sourceId, miniAddress }) {
  if (
    ![artifactId, sourceId].every((id) => typeof id === "string" && /^[a-z0-9]{24}$/.test(id)) ||
    artifactId === sourceId ||
    !isIPv4(miniAddress) ||
    !/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(miniAddress)
  ) {
    throw new Error("Expected distinct panel ids and the mini's tailnet address");
  }
}

// Never accept URLs, commands, credentials or OAuth callbacks from the artifact.
export function launchProvider(provider, run = execFileSync) {
  if (provider !== "Claude" && provider !== "Codex") throw new Error("Unexpected provider");
  const url =
    provider === "Claude"
      ? "http://127.0.0.1:20128/dashboard/providers/claude"
      : "http://127.0.0.1:20128/dashboard/providers/codex";
  run("/usr/bin/open", [url], { stdio: "ignore", timeout: 5000 });
}

export async function protectedGateway(get = fetch) {
  try {
    const res = await get("http://127.0.0.1:20128/api/health/ping", {
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    await res.body?.cancel();
    return res.status === 200 && res.headers.get("x-jc-reauth") === "same-account-v1";
  } catch {
    return false;
  }
}

function eligible(report) {
  const obs = report.observer;
  if (
    obs?.status !== "fresh" ||
    obs.lastError !== null ||
    ![report.generatedAt, obs.servedAt, obs.lastSuccessAt].every((value) => {
      const age = Date.now() - Date.parse(value);
      return age >= -60000 && age <= 150000;
    })
  )
    return [];
  const list = [];
  for (const provider of ["Claude", "Codex"]) {
    const data = provider === "Claude" ? report.accounts : report.codexAccounts;
    if (!Array.isArray(data)) continue;
    const rows = data.filter((a) => a?.authorized === true);
    if (
      !rows.every((a) =>
        [a.connectionId, a.email].every((v) => typeof v === "string" && v.trim())
      ) ||
      new Set(rows.map((a) => a.connectionId)).size !== rows.length
    )
      continue;
    if (
      provider === "Claude" &&
      (!Array.isArray(report.pool?.authorized) ||
        rows.length !== report.pool.authorized.length ||
        !rows.every((a) => report.pool.authorized.includes(a.shortId)))
    )
      continue;
    for (const row of rows) {
      if (
        row.login?.state === "missing" &&
        !rows.some(
          (a) => a !== row && a.email.trim().toLowerCase() === row.email.trim().toLowerCase()
        )
      )
        list.push({ provider, id: row.connectionId, email: row.email });
    }
  }
  return list;
}

// Requests expire on restart, disconnect, version change or a different account reading.
// Keep the previous nonce for a click concurrent with publication of a heartbeat.
export function createLauncher(
  config,
  version,
  call = request,
  check = isMiniTunnel,
  probe = protectedGateway,
  open = launchProvider
) {
  const id = config.artifactId,
    site = id + "-v" + version;
  let issued = [],
    lastOpen = 0;
  return async (report) => {
    const previous = issued;
    issued = [];
    if (!report || !Number.isSafeInteger(version) || version < 1) return {};
    const candidates = eligible(report);
    if (!candidates.length || !(await probe())) return {};
    const head = await call("/v0/artifacts/" + id);
    if (
      head?.id !== id ||
      head.latestVersion !== version ||
      head.type !== "html" ||
      head.status !== "active" ||
      head.title !== "Claude · Omni Route"
    )
      return {};
    const req = previous.length ? await call(target(id) + "-open") : null;
    const now = Date.now();
    const valid = previous.filter((x) => now >= x.at && now - x.at < 30000);
    const nonce = valid.find((x) => x.key === req?.challenge);
    const row = nonce?.candidates.find((a) => a.id === req.id && a.provider === req.provider);
    let opened;
    if (
      row &&
      now - lastOpen >= 15000 &&
      check(config.miniAddress) &&
      eligible(report).some(
        (a) => a.id === row.id && a.provider === row.provider && a.email === row.email
      )
    ) {
      lastOpen = now;
      open(row.provider);
      opened = nonce.key;
    }
    const challenge = randomUUID();
    issued = [{ key: challenge, at: now, candidates }, ...(opened ? [] : valid.slice(0, 1))];
    return { site, challenge, opened };
  };
}

export function createMirror(config, call = request, check = isMiniTunnel, launcher) {
  checkTarget(config);
  const { artifactId: id, sourceId, miniAddress } = config;
  const source =
    "/v0/connections/mini-16/api/v0/artifacts/" +
    sourceId +
    "/api/v1/kv/entry?key=omni-route%2Fusage";
  let sent;
  return async () => {
    const health = target(id) + "-health";
    let report;
    try {
      report = await call(source);
      if (
        report?.schema !== "omni-route-usage/v1" ||
        !Array.isArray(report.accounts) ||
        !Number.isFinite(Date.parse(report.generatedAt)) ||
        !report.observer
      ) {
        throw new Error("Invalid mini report");
      }
    } catch (error) {
      await launcher?.(null);
      await call(health, { tunnel: false, sourceOffline: true });
      throw error;
    }
    // Keep the original observer timestamps even after a reconnect or restart.
    const key = JSON.stringify([report.generatedAt, report.observer.servedAt]);
    if (key !== sent) {
      await call(target(id), { report });
      sent = key;
    }
    const reachable = check(miniAddress);
    const capability = await launcher?.(reachable ? report : null).catch(() => ({}));
    await call(health, {
      ...capability,
      tunnel: reachable,
      checkedAt: Date.now(),
      generatedAt: report.generatedAt,
    });
    return reachable;
  };
}

async function main() {
  const [mode, configFile] = process.argv.slice(2);
  const config = JSON.parse(readPrivateFile(configFile));
  checkTarget(config);
  const { artifactId } = config;
  const panel = await request("/v0/artifacts/" + artifactId);
  if (
    panel?.id !== artifactId ||
    panel.type !== "html" ||
    panel.status !== "active" ||
    panel.title !== "Claude · Omni Route"
  )
    throw new Error("Unexpected local panel");
  if (mode === "--publish" || mode === "--preview") {
    const template = readFileSync(new URL("./panel/index.html", import.meta.url), "utf8");
    const html = template.replace("const MINI_CLIENT = false;", "const MINI_CLIENT = true;");
    if (template === html) throw new Error("Missing panel mode");
    return publishPanel({
      config: { happy: { socketPath, tokenFile, artifactId } },
      html,
      write: mode === "--publish",
    });
  }
  if (mode !== "--run" && mode !== "--once") throw new Error("Unknown mode");
  const launcher = mode === "--run" ? createLauncher(config, panel.latestVersion) : undefined;
  if (launcher) {
    const html = readFileSync(new URL("./panel/index.html", import.meta.url), "utf8").replace(
      "const MINI_CLIENT = false;",
      "const MINI_CLIENT = true;"
    );
    const preview = await publishPanel({
      config: { happy: { socketPath, tokenFile, artifactId } },
      html,
      log: () => {},
    });
    if (
      preview.changed ||
      (await request("/v0/artifacts/" + artifactId)).latestVersion !== panel.latestVersion
    )
      throw new Error("Panel version mismatch");
  }
  const poll = createMirror(config, request, isMiniTunnel, launcher);
  if (mode === "--once") {
    console.log("Panel updated, mini tunnel verified:", await poll());
    return;
  }
  let failed = false;
  async function tick() {
    try {
      await poll();
      if (failed) console.log("Mini available");
      failed = false;
    } catch {
      if (!failed) console.error("Mini report unavailable, retrying");
      failed = true;
    }
    setTimeout(tick, 15000);
  }
  await tick();
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(() => {
    console.error("Mini client failed");
    process.exitCode = 1;
  });
}
