#!/usr/bin/env node
// Production server. HOST and PORT come from the environment or .env. It listens
// on this machine only unless HOST says otherwise.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { cleanDeadJobDirs } from "../src/lib/cli-exec.ts";
import { loadEnv, ROOT } from "./load-env.mjs";

// The files Next itself reads in production, in its order.
loadEnv(".env.production.local", ".env.local", ".env.production", ".env");

if (process.env.DATABASE_URL) {
  console.error(
    "\n  WARNING: DATABASE_URL is set for the running app. It is the privileged database login, which" +
      "\n  bypasses row-level security, and the app never needs it. Move it from .env to .env.admin, where" +
      "\n  npm run db:init reads it. It is being withheld from the server for this run.\n",
  );
}

// What an AI CLI left behind when the last server was killed. Not worth refusing
// to start for.
await cleanDeadJobDirs(path.resolve(ROOT, process.env.DATA_DIR || "data")).catch((err) => {
  console.error("  Could not clear old AI job folders:", err.message);
});

const host = process.env.HOST || "127.0.0.1";
const port = process.env.PORT || "3008";
const next = createRequire(import.meta.url).resolve("next/dist/bin/next");

const child = spawn(process.execPath, [next, "start", "-H", host, "-p", port], {
  cwd: ROOT,
  stdio: "inherit",
  // Set but empty, so that Next does not fill it in again from .env.
  env: { ...process.env, DATABASE_URL: "" },
});
// Windows has no signals to pass on: there the server is simply ended, and this
// script with it.
const WINDOWS = process.platform === "win32";
let stopped = false;
for (const signal of WINDOWS ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    stopped = true;
    if (WINDOWS) child.kill();
    else child.kill(signal);
  });
}
child.on("exit", (code, signal) => {
  if (signal && !WINDOWS) {
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  } else process.exit(WINDOWS && stopped ? 0 : (code ?? 1));
});
