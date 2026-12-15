#!/usr/bin/env node
import { spawnSync } from "node:child_process";

function runDemo() {
  const pnpmCli = process.env.npm_execpath;
  const [command, args] = pnpmCli
    ? [process.execPath, [pnpmCli, "demo"]]
    : process.platform === "win32"
      ? [process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "pnpm.cmd", "demo"]]
      : ["pnpm", ["demo"]];

  return spawnSync(command, args, {
    encoding: "utf8",
    env: {
      ...process.env,
      SETTLER_DEMO_TMP: process.env.SETTLER_WRITE_FIXTURES === "1" ? "0" : "1",
    },
  });
}

const runA = runDemo();
const runB = runDemo();

if (runA.status !== 0 || runB.status !== 0) {
  process.stderr.write(runA.stderr || runB.stderr || "demo execution failed\n");
  process.exit(1);
}

const a = (runA.stdout.match(/Run Fingerprint:\s*(\w+)/) || [])[1];
const b = (runB.stdout.match(/Run Fingerprint:\s*(\w+)/) || [])[1];

if (!a || !b || a !== b) {
  console.error("❌ Determinism check failed: fingerprint drift detected");
  process.exit(1);
}

console.log(`✅ Determinism verified: ${a}`);
