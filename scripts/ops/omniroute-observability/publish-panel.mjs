// Publishes panel/index.html as a new version of the panel's Happy artifact (the `happy` block of
// the observability config), through the daemon socket. Without --write it only reads and says
// what it would do. The daemon token is read from its file and never printed.
//
// Usage: node publish-panel.mjs /absolute/path/to/config.json [--write]

import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { exchange, loadConfig, readPrivateFile } from "./server.mjs";

const PANEL_FILE = "index.html";
const VERSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function call({ socketPath, token, method, path, body }) {
  const headers = { authorization: `Bearer ${token}`, accept: "application/json" };
  if (body) {
    headers["content-type"] = "application/json";
    headers["content-length"] = Buffer.byteLength(body.text);
    if (body.version) headers["if-match"] = body.version;
  }
  const answer = await exchange({
    options: { socketPath, path, method, headers },
    body: body?.text,
    deadlineMs: 15_000,
    label: `happy ${method}`,
  });
  let json = null;
  try {
    json = JSON.parse(answer.text);
  } catch {
    // Only the status is used then.
  }
  return { status: answer.status, json, text: answer.text };
}

export async function publishPanel({ config, html, write = false, log = console.log }) {
  const { socketPath, tokenFile, artifactId } = config.happy ?? {};
  if (!socketPath || !tokenFile || !artifactId) throw new Error("config.happy is incomplete");
  const token = readPrivateFile(tokenFile).trim();
  const base = `/v0/artifacts/${encodeURIComponent(artifactId)}`;
  const head = await call({ socketPath, token, method: "GET", path: base });
  if (head.status !== 200) throw new Error(`artifact read returned HTTP ${head.status}`);
  const artifact = head.json?.artifact;
  if (
    artifact?.status !== "active" ||
    !VERSION_RE.test(artifact.version ?? "") ||
    !Number.isInteger(artifact.latestVersion)
  ) {
    throw new Error("panel artifact is not active or has invalid version metadata");
  }
  const current = await call({
    socketPath,
    token,
    method: "GET",
    path: `${base}/versions/${artifact.latestVersion}/files/${PANEL_FILE}`,
  });
  if (current.status !== 200) throw new Error(`panel file read returned HTTP ${current.status}`);
  const same = current.text === html;
  log(`artifact ${artifactId} type=${artifact.type} version=${artifact.latestVersion} ` +
    `current=${current.text.length} B new=${html.length} B ${same ? "unchanged" : "changed"}`);
  if (same || !write) return { changed: !same, written: false };
  const text = JSON.stringify({ mutationId: randomUUID(), files: [{ path: PANEL_FILE, text: html }] });
  const done = await call({ socketPath, token, method: "PATCH", path: base, body: { text, version: artifact.version } });
  if (done.status < 200 || done.status >= 300) {
    const code = typeof done.json?.code === "string" && /^[a-z_]{1,40}$/.test(done.json.code) ? done.json.code : "";
    throw new Error(`panel write returned HTTP ${done.status} ${code}`.trim());
  }
  log(`written: version ${done.json?.artifact?.latestVersion ?? "?"}`);
  return { changed: true, written: true };
}

// Same entry check as server.mjs: paths with spaces, accents or symlinks still match.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [configPath, flag] = process.argv.slice(2);
  const html = readFileSync(new URL("./panel/index.html", import.meta.url), "utf8");
  publishPanel({ config: loadConfig(configPath), html, write: flag === "--write" }).catch((error) => {
    console.error(`publish failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
