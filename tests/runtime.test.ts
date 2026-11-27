import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test, vi } from "vitest";
import { main } from "../src/cli.js";
import { Sessions } from "../src/sessions.js";
import { loadConfig } from "../src/config.js";
import { runCommand } from "../src/tools/command.js";

test("resumes a saved session with completed history and an interrupted tool outcome", () => {
  const sessions = new Sessions(":memory:");
  const session = sessions.create("repo", "scripted/demo");
  sessions.begin(session.id);
  sessions.append(session.id, { role: "user", text: "Task" });
  sessions.append(session.id, { role: "assistant", text: "", calls: [{ id: "1", name: "edit", input: {} }] });
  expect(sessions.history(session.id).at(-1)).toMatchObject({ role: "tool", result: { ok: false } });
  expect(sessions.open(session.id, "other")).toBeUndefined();
  sessions.close();
});

test("keeps provider credentials in environment configuration and supports named compatible profiles", async () => {
  const home = await mkdtemp(join(tmpdir(), "yah-config-"));
  try {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(home, "config.json"), JSON.stringify({
      defaultModel: "local/example",
      providers: { local: { type: "openai-compatible", baseURL: "http://127.0.0.1:11434/v1" } },
      models: { "local/example": { model: "example", contextLimit: 8000 } },
    }));
    const config = await loadConfig({ YAH_HOME: home });
    expect(config.defaultModel).toBe("local/example");
    expect(config.providers.local).toMatchObject({ type: "openai-compatible" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("captures child exit status and omits configured secrets", async () => {
  const signal = new AbortController().signal;
  const script = 'process.stdout.write(String(process.env.YAH_TEST_SECRET));process.exit(7)';
  const command = process.platform === "win32"
    ? "& '" + process.execPath + "' -e '" + script + "'"
    : "'" + process.execPath + "' -e '" + script + "'";
  const result = await runCommand(command, process.cwd(), { ...process.env, YAH_TEST_SECRET: "secret" }, ["YAH_TEST_SECRET"], signal);
  expect(result).toMatchObject({ status: "exited", exitCode: 7, output: "undefined" });
}, 20_000);

test.each(["timeout", "cancelled"] as const)("a command reporting %s stops its child processes", async (status) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "yah-command-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const fixture = fileURLToPath(new URL("./fixtures/command-tree.mjs", import.meta.url));
  const command = (process.platform === "win32" ? "& " : "") + "'" + process.execPath + "' '" + fixture + "'";
  const controller = new AbortController();
  const portFile = join(root, "child-port");
  const pending = runCommand(command, root, process.env, [], controller.signal, status === "timeout" ? 5_000 : 10_000);

  if (status === "cancelled") {
    try {
      await expect.poll(async () => Number(await readFile(portFile, "utf8").catch(() => "")), { timeout: 5_000 })
        .toBeGreaterThan(0);
    } finally {
      controller.abort();
      await pending;
    }
  }
  expect(await pending).toMatchObject({ status });

  const port = Number(await readFile(portFile, "utf8"));
  expect(port).toBeGreaterThan(0);
  await expect(new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.destroy();
      resolve();
    });
  })).rejects.toMatchObject({ code: "ECONNREFUSED" });
}, 20_000);

test("runs the keyless CLI demo with approvals, actual test output, and a diff", async () => {
  const home = await mkdtemp(join(tmpdir(), "yah-cli-"));
  const input = new PassThrough();
  const output = new PassThrough();
  let terminal = "";
  output.on("data", (chunk) => { terminal += String(chunk); });
  input.end("Fix the failing test\ny\ny\ny\n/diff\n/quit\n");
  let fixture: string | undefined;
  try {
    if (process.platform === "win32") vi.stubEnv("TEMP", tmpdir().toUpperCase());
    const env = { ...process.env, YAH_HOME: home };
    const exit = await main(["demo"], { input, output, error: output, env });
    fixture = terminal.match(/^Demo workspace: (.*)$/m)?.[1].trimEnd();
    expect(exit).toBe(0);
    expect(fixture).toBeTruthy();
    expect(fixture).toBe(await realpath(fixture!));
    expect(terminal).toMatch(/Check exited with code 1/);
    expect(terminal).toMatch(/Check exited with code 0/);
    expect(terminal).toContain("+  return left + right;");
    expect(await readFile(join(fixture!, "math.mjs"), "utf8")).toContain("left + right");
    const sessions = new Sessions(join(home, "sessions.sqlite"));
    try {
      const [session] = sessions.list(fixture!);
      expect(sessions.approvals(session.id).map(({ allowed }) => allowed)).toEqual([true, true, true]);
      sessions.append(session.id, { role: "tool", id: "edited-after-check", name: "edit_file",
        result: { ok: true, value: { path: "math.mjs" } } });
      terminal = "";
      const resume = new PassThrough();
      resume.end("/resume " + session.id + "\n/status\n/quit\n");
      await main([], { input: resume, output, error: output, env, cwd: fixture });
      expect(terminal).toContain("Resumed:");
      expect(terminal).toContain("before later edits");
    } finally {
      sessions.close();
    }
  } finally {
    vi.unstubAllEnvs();
    if (fixture) await rm(fixture, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
}, 30_000);
