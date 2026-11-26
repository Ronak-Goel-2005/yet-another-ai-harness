import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const npm = process.env.npm_execpath;
const passed = process.argv[2];
if (!npm || !passed) throw new Error("Run npm run smoke:release -- <tarball>.");
const archive = /^https:\/\//.test(passed) ? passed : resolve(passed);
const root = await mkdtemp(join(tmpdir(), "yah-release-"));
const prefix = join(root, "install");
const env = { ...process.env, YAH_HOME: join(root, "data") };
let fixture;
try {
  execFileSync(process.execPath, [npm, "install", "--global", "--prefix", prefix, "--ignore-scripts", archive], { stdio: "inherit", env });
  const cli = join(prefix, ...(process.platform === "win32" ? [] : ["lib"]),
    "node_modules", "yet-another-harness", "dist", "cli.js");
  const version = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;
  const run = (args, options = {}) => execFileSync(process.execPath, [cli, ...args], {
    cwd: root, env, encoding: "utf8", timeout: 30_000, ...options,
  });
  assert.equal(run(["--version"]).trim(), version);
  const out = run(["demo"], { input: "Fix the failing test\ny\ny\ny\n/diff\n/status\n/quit\n" });
  fixture = out.match(/^Demo workspace: (.+)$/m)?.[1].trimEnd();
  const session = out.match(/^Session: (.+)$/m)?.[1].trimEnd();
  assert.ok(fixture);
  assert.ok(session);
  assert.match(out, /Check exited with code 1/);
  assert.match(out, /Check exited with code 0/);
  assert.match(out, /\+  return left \+ right;/);
  assert.match(await readFile(join(fixture, "math.mjs"), "utf8"), /return left \+ right;/);
  const resumed = run([], { input: "/resume " + session + "\n/quit\n", cwd: fixture });
  assert.match(resumed, /Fixed addition and verified the test passes/);
  console.log("Installed " + version + " and verified the keyless demo, diff, and session resume.");
} finally {
  if (fixture && basename(fixture).startsWith("yah-demo-")
    && await realpath(dirname(fixture)) === await realpath(tmpdir())) {
    await rm(fixture, { recursive: true, force: true });
  }
  await rm(root, { recursive: true, force: true });
}
