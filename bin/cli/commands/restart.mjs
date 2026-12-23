import { t } from "../i18n.mjs";
import { runStopCommand } from "./stop.mjs";
import { sleep } from "../utils/pid.mjs";

export function registerRestart(program) {
  program
    .command("restart")
    .description(t("restart.description"))
    .option("--port <port>", t("serve.port"), "20128")
    .action(async (opts) => {
      const exitCode = await runRestartCommand(opts);
      if (exitCode !== 0) process.exit(exitCode);
    });
}

export async function runRestartCommand(opts = {}, deps = {}) {
  console.log(t("restart.restarting"));

  // The port is still held, so a new server could not bind it.
  const stopCode = await (deps.runStop || runStopCommand)(opts);
  if (stopCode !== 0) return stopCode;
  await (deps.sleep || sleep)(1000);

  const runServe = deps.runServe || (await import("./serve.mjs")).runServe;
  await runServe(opts);
  return 0;
}
