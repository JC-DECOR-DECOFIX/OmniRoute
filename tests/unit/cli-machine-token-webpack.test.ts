import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";

const require = createRequire(import.meta.url);
type BuildStats = {
  hasErrors(): boolean;
  toString(options: { all: boolean; errors: boolean }): string;
};

test("Webpack standalone preserves machine-token authentication", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omniroute-cli-webpack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dependency = join(dir, "node_modules", "node-machine-id");
  mkdirSync(dependency, { recursive: true });
  writeFileSync(
    join(dependency, "index.js"),
    `exports.machineIdSync = (raw) => process.env.OMNIROUTE_TEST_NO_MACHINE_ID
      ? "" : raw ? "fixture-raw-id" : "fixture-hashed-id";`
  );

  function transpile(source: string, dest: string) {
    const file = readFileSync(new URL(`../../src/${source}`, import.meta.url), "utf8");
    const { outputText } = ts.transpileModule(file, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    writeFileSync(join(dir, dest), outputText);
  }
  transpile("lib/machineToken.ts", "machine-token.js");
  transpile("lib/middleware/cliTokenAuth.ts", "verify.js");
  transpile("server/authz/headers.ts", "headers.js");
  // Like calling Next's headers() outside a request scope; no server or network is started.
  writeFileSync(join(dir, "next-headers.js"), `export function headers() { throw new Error(); }`);

  const { webpack } = require("next/dist/compiled/webpack/webpack");
  const stats = await new Promise<BuildStats>((resolve, reject) => {
    webpack(
      {
        context: dir,
        mode: "production",
        target: "node",
        entry: "./verify.js",
        output: { path: dir, filename: "verify.cjs", library: { type: "commonjs2" } },
        optimization: { minimize: false },
        module: {
          rules: [{ test: /\.js$/, type: "javascript/auto", parser: { createRequire: true } }],
        },
        resolve: {
          alias: {
            "@/lib/machineToken$": join(dir, "machine-token.js"),
            "@/server/authz/headers$": join(dir, "headers.js"),
            "next/headers$": join(dir, "next-headers.js"),
          },
        },
        externals: { "node-machine-id": "commonjs node-machine-id" },
        cache: false,
      },
      (error: Error | null, result: BuildStats) => (error ? reject(error) : resolve(result))
    );
  });
  assert.equal(stats.hasErrors(), false, stats.toString({ all: false, errors: true }));

  const probe = `import { createHash, createHmac } from "node:crypto";
    const { isCliTokenAuthValid } = (await import("./verify.cjs")).default;
    const salt = process.env.OMNIROUTE_CLI_SALT;
    const hmac = createHmac("sha256", "fixture-raw-id").update(salt).digest("hex");
    const legacy = createHash("sha256").update("fixture-hashed-id" + salt).digest("hex").slice(0, 32);
    function verify(token, ip = "127.0.0.1") {
      const headers = new Headers();
      if (token !== undefined) headers.set("x-omniroute-cli-token", token);
      return isCliTokenAuthValid({ headers, ip });
    }
    const report = {
      current: await verify(hmac),
      legacy: await verify(legacy),
      incorrect: await verify(hmac.replace(/^./, hex => hex === "0" ? "1" : "0")),
      absent: await verify(undefined),
      nonLoopback: await verify(hmac, "192.0.2.1"),
    };
    process.env.OMNIROUTE_TEST_NO_MACHINE_ID = "1";
    report.noIdentifier = await verify(hmac);
    console.log(JSON.stringify(report));`;
  const wrapper = join(dir, "server-ws.mjs");
  writeFileSync(wrapper, probe);

  for (const [args, cwd] of [
    [[wrapper], tmpdir()],
    [["--input-type=module", "-e", probe], dir],
  ] as const) {
    const report = JSON.parse(
      execFileSync(process.execPath, args, {
        cwd,
        encoding: "utf8",
        env: { OMNIROUTE_CLI_SALT: "fixture-salt" },
        timeout: 5_000,
      })
    );
    assert.deepEqual(report, {
      current: true,
      legacy: true,
      incorrect: false,
      absent: false,
      nonLoopback: false,
      noIdentifier: false,
    });
  }
});
