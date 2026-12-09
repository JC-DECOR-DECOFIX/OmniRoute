import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const require = createRequire(import.meta.url);
const optional = "@huggingface/transformers";

test("Turbopack preserves optional local embeddings in the compiled route", (t) => {
  const locked = require("../../package-lock.json").packages;
  const nativePackages = Object.keys(locked["node_modules/next"].optionalDependencies).filter(
    (pkg) => pkg.startsWith(`@next/swc-${process.platform}-${process.arch}`)
  );
  if (nativePackages.length === 0) {
    return t.skip("Next.js has no native Turbopack binding on this platform");
  }
  // Check before invoking Next so it cannot download a missing native binding.
  const installedBindings = nativePackages.filter((pkg) =>
    existsSync(join(repo, "node_modules", pkg, "package.json"))
  );
  assert.ok(installedBindings.length, "Install the locked native Next.js build dependencies");
  for (const pkg of ["next", ...installedBindings]) {
    assert.equal(require(`${pkg}/package.json`).version, locked[`node_modules/${pkg}`].version);
  }

  const dir = mkdtempSync(join(tmpdir(), "omniroute-turbopack-optional-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixtureState = join(dir, "state");
  mkdirSync(fixtureState);
  const write = (path: string, content: string) => writeFileSync(join(dir, path), content);
  // Copy only Next's build closure. A link to the repo would expose the actual optional package.
  const buildPackages = [
    "next",
    "react",
    "react-dom",
    "scheduler",
    "@next/env",
    "@swc/helpers",
    "tslib",
    "baseline-browser-mapping",
    "caniuse-lite",
    "postcss",
    "nanoid",
    "picocolors",
    "source-map-js",
    "styled-jsx",
    "client-only",
    ...installedBindings,
  ];
  for (const pkg of buildPackages) {
    cpSync(join(repo, "node_modules", pkg), join(dir, "node_modules", pkg), { recursive: true });
  }

  write("package.json", JSON.stringify({ name: "omniroute-turbopack-fixture", private: true }));
  write(
    "next.config.mjs",
    `export default {
    distDir: process.env.FIXTURE_DIST,
    turbopack: { root: process.cwd(), resolveAlias: {
      "@omniroute/open-sse/utils/error.ts": "./sanitize.mjs",
    } },
    experimental: { turbopackFileSystemCacheForBuild: false, cpus: 1 },
    serverExternalPackages: [${JSON.stringify(optional)}],
  };`
  );
  write("sanitize.mjs", 'export const sanitizeErrorMessage = () => "sanitized fixture error";');
  mkdirSync(join(dir, "app/api/probe"), { recursive: true });
  write(
    "app/api/probe/embedding.ts",
    readFileSync(join(repo, "src/lib/memory/embedding/transformersLocal.ts"), "utf8")
  );
  write(
    "app/api/probe/route.js",
    `import { embedTransformers } from "./embedding";
    export async function GET() {
      const result = await embedTransformers("synthetic input");
      return Response.json("vector" in result ? { vector: Array.from(result.vector) } : { reason: result.reason });
    }`
  );

  function run(args: string[], distDir: string) {
    return execFileSync(process.execPath, args, {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        // Next's conf module calls os.homedir() at import time. Preserve discovery,
        // but force Next's CI config and XDG writes into the disposable fixture.
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
        CI: "true",
        XDG_CACHE_HOME: fixtureState,
        XDG_CONFIG_HOME: fixtureState,
        XDG_DATA_HOME: fixtureState,
        XDG_STATE_HOME: fixtureState,
        TMPDIR: dir,
        FIXTURE_DIST: distDir,
        NEXT_TELEMETRY_DISABLED: "1",
        RAYON_NUM_THREADS: "2",
      },
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 512 * 1024,
    });
  }

  for (const present of [false, true]) {
    if (present) {
      mkdirSync(join(dir, "node_modules", optional), { recursive: true });
      write(
        `node_modules/${optional}/package.json`,
        JSON.stringify({ name: optional, version: "0.0.0", main: "index.cjs" })
      );
      write(
        `node_modules/${optional}/index.cjs`,
        `exports.pipeline = async (task, model, opts) => {
        if (task !== "feature-extraction" || opts.dtype !== "q8") throw new Error("fixture contract");
        return async () => ({ dims: [1, 1, 2], data: [1, 2] });
      };`
      );
    }
    const dist = present ? ".next-present" : ".next-absent";
    run(
      [
        "node_modules/next/dist/bin/next",
        "build",
        "--turbopack",
        "--experimental-app-only",
        "--experimental-build-mode",
        "compile",
      ],
      dist
    );
    // Run the emitted handler directly; no listen(), models or real providers.
    const result = run(
      [
        "-e",
        `const { routeModule } = require("./" + process.env.FIXTURE_DIST + "/server/app/api/probe/route.js");
      routeModule.userland.GET().then(res => res.json()).then(result => console.log(JSON.stringify(result))).catch(() => process.exit(1));`,
      ],
      dist
    );
    assert.deepEqual(
      JSON.parse(result),
      present ? { vector: [1, 2] } : { reason: "model_load_failed" }
    );
    const trace: { files: string[] } = JSON.parse(
      readFileSync(join(dir, dist, "server/app/api/probe/route.js.nft.json"), "utf8")
    );
    const traced = trace.files.filter((file) =>
      file.replaceAll("\\", "/").includes(`/node_modules/${optional}/`)
    );
    assert.deepEqual(
      traced.map((file) => file.split(/[\\/]/).at(-1)).sort(),
      present ? ["index.cjs", "package.json"] : []
    );
  }
});
