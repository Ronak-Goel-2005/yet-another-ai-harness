import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test, vi } from "vitest";
import { main } from "../src/cli.js";
import type { Config } from "../src/config.js";
import { liveProvider } from "../src/providers/live.js";
import { Sessions } from "../src/sessions.js";
import type { Message, Provider } from "../src/types.js";

vi.mock("../src/providers/live.js", () => ({ liveProvider: vi.fn() }));
vi.mock(import("../src/integrations/skills.js"), async (load) => {
  const { discoverSkills } = await load();
  return { discoverSkills: (workspace) => discoverSkills(workspace, join(workspace.root, "user-skills")) };
});

async function fixture(settings: Partial<Pick<Config, "checks" | "mcp">> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "yah-acceptance-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "repo");
  const home = join(root, "data");
  await mkdir(cwd);
  await mkdir(home);
  execFileSync("git", ["init", "--quiet", "--template="], { cwd });
  await writeFile(join(cwd, "AGENTS.md"), "Keep the acceptance fixture small.\n");
  await writeFile(join(home, "config.json"), JSON.stringify({
    defaultModel: "openai/fixture",
    models: { "openai/fixture": { model: "fixture", contextLimit: 8_000 } },
    ...settings,
  }));
  return { cwd, home };
}

async function invoke({ cwd, home }: Awaited<ReturnType<typeof fixture>>, args: string[], commands = "") {
  const input = new PassThrough();
  const output = new PassThrough();
  const error = new PassThrough();
  let stdout = "";
  let stderr = "";
  output.on("data", (chunk) => { stdout += String(chunk); });
  error.on("data", (chunk) => { stderr += String(chunk); });
  input.end(commands);
  const exit = await main(args, { input, output, error, cwd, env: { ...process.env, YAH_HOME: home } });
  return { exit, stdout, stderr };
}

test.each([
  { edits: false, check: false },
  { edits: true, check: false },
  { edits: false, check: true },
  { edits: true, check: true },
])("one-shot grants keep edits ($edits) and named checks ($check) independent", async ({ edits, check }) => {
  const command = (process.platform === "win32" ? "& " : "") + "'" + process.execPath + "' verify.mjs";
  const workspace = await fixture({ checks: { verify: command, ungranted: "echo ungranted" } });
  await writeFile(join(workspace.cwd, "verify.mjs"), 'process.stdout.write("fixture check"); process.exit(7);\n');
  const step = vi.fn<Provider["step"]>()
    .mockResolvedValueOnce({ text: "", calls: [
      { id: "read", name: "read_file", input: { path: "AGENTS.md" } },
      { id: "create", name: "create_file", input: { path: "note.txt", content: "Edited in one-shot mode.\n" } },
      { id: "verify", name: "run_check", input: { name: "verify", command: "echo substituted" } },
      { id: "ungranted", name: "run_check", input: { name: "ungranted" } },
      { id: "shell", name: "run_command", input: { command: "echo blocked" } },
    ] })
    .mockResolvedValueOnce({ text: "Finished the fixture.", calls: [] });
  vi.mocked(liveProvider).mockReturnValue({ step });

  const { exit, stdout, stderr } = await invoke(workspace, [
    "run", "--prompt", "Inspect the fixture.", "--json",
    ...(edits ? ["--allow-edits"] : []),
    ...(check ? ["--allow-check", "verify"] : []),
  ]);
  expect(exit, stderr || stdout).toBe(0);
  expect(stderr).toBe("");
  expect(stdout.trimEnd().split("\n")).toHaveLength(1);
  expect(JSON.parse(stdout)).toEqual({
    reason: "completed",
    message: "Finished the fixture.",
    model: "openai/fixture",
    editedPaths: edits ? ["note.txt"] : [],
    checks: check ? [expect.objectContaining({
      command, status: "exited", exitCode: 7, output: "fixture check", historical: false,
    })] : [],
  });

  const [{ tools, system }] = step.mock.calls[0];
  expect(system).toContain("Permission profile: one-shot");
  expect(tools).toHaveProperty("read_file");
  expect(tools).not.toHaveProperty("run_command");
  if (edits) expect(tools).toHaveProperty("create_file");
  else expect(tools).not.toHaveProperty("create_file");
  if (check) {
    expect(tools.run_check.description).not.toContain("ungranted");
    expect(tools.run_check.schema).toMatchObject({ properties: { name: { enum: ["verify"] } } });
  } else {
    expect(tools).not.toHaveProperty("run_check");
  }

  const results = step.mock.calls[1][0].messages.filter((message) => message.role === "tool");
  expect(results.map(({ id, result }) => [id, result.ok])).toEqual([
    ["read", true], ["create", edits], ["verify", check], ["ungranted", false], ["shell", false],
  ]);
  const note = readFile(join(workspace.cwd, "note.txt"), "utf8");
  if (edits) await expect(note).resolves.toBe("Edited in one-shot mode.\n");
  else await expect(note).rejects.toMatchObject({ code: "ENOENT" });
}, 15_000);

test("compacts a resumed session and keeps its full transcript and recent tool pairs", async () => {
  const workspace = await fixture();
  const database = join(workspace.home, "sessions.sqlite");
  const earlier: Message[] = [
    { role: "user", text: "Inspect the fixture structure." },
    { role: "assistant", text: "The fixture has one instruction file.", calls: [] },
  ];
  const recent: Message[] = [
    { role: "user", text: "Read the instructions." },
    { role: "assistant", text: "", calls: [{ id: "read", name: "read_file", input: { path: "AGENTS.md" } }] },
    { role: "tool", id: "read", name: "read_file", result: { ok: true, value: "Keep the acceptance fixture small." } },
    { role: "assistant", text: "I read the instructions.", calls: [] },
  ];
  const seeded = new Sessions(database);
  const session = seeded.create(workspace.cwd, "openai/fixture");
  for (const message of [...earlier, ...recent]) seeded.append(session.id, message);
  seeded.close();

  const summarize = vi.fn<NonNullable<Provider["summarize"]>>().mockResolvedValue("Inspected the fixture structure.");
  const step = vi.fn<Provider["step"]>().mockResolvedValue({ text: "The fixture is ready.", calls: [] });
  vi.mocked(liveProvider).mockReturnValue({ summarize, step });

  const resume = "/resume " + session.id + "\n";
  const compacted = await invoke(workspace, [], resume + "/compact\n/quit\n");
  expect(compacted).toMatchObject({ exit: 0, stderr: "" });
  expect(compacted.stdout).toContain("The full transcript is retained.");

  const restarted = await invoke(workspace, [], resume + "What should I do next?\n/quit\n");
  expect(restarted).toMatchObject({ exit: 0, stderr: "" });
  expect(restarted.stdout).toContain("Resumed: " + session.id);
  expect(summarize).toHaveBeenCalledExactlyOnceWith(expect.any(String), JSON.stringify(earlier), expect.any(AbortSignal));

  const request = step.mock.calls[0][0];
  expect(request.system).toContain("Permission profile: ask");
  expect(request.messages).toEqual([
    { role: "user", text: "Summary of earlier conversation:\nInspected the fixture structure." },
    ...recent,
    { role: "user", text: expect.stringContaining("Root AGENTS.md (repository instructions):\nKeep the acceptance fixture small.") },
  ]);
  const reopened = new Sessions(database);
  try {
    expect(reopened.readSummary(session.id)).toEqual({ count: earlier.length, text: "Inspected the fixture structure." });
    expect(reopened.history(session.id).slice(0, earlier.length + recent.length)).toEqual([...earlier, ...recent]);
  } finally {
    reopened.close();
  }
});

test("auto-edit validates paths and still requests approval for shell and MCP calls", async () => {
  const echoServer = fileURLToPath(new URL("./fixtures/mcp-echo.mjs", import.meta.url));
  const workspace = await fixture({
    mcp: { echo: { type: "stdio", command: process.execPath, args: [echoServer], env: [] } },
  });
  const gitConfig = join(workspace.cwd, ".git", "config");
  const before = await readFile(gitConfig, "utf8");
  const step = vi.fn<Provider["step"]>()
    .mockImplementationOnce(async ({ tools }) => {
      const echo = Object.keys(tools).find((name) => name.startsWith("mcp_echo_echo_"));
      expect(echo).toBeDefined();
      return { text: "", calls: [
        { id: "allowed-edit", name: "create_file", input: { path: "note.txt", content: "Allowed edit.\n" } },
        { id: "protected-edit", name: "edit_file", input: { path: ".git/config", oldText: "bare = false", newText: "bare = true" } },
        { id: "shell", name: "run_command", input: { command: "echo should-not-run" } },
        { id: "mcp", name: echo!, input: { text: "Ask before calling" } },
      ] };
    })
    .mockResolvedValueOnce({ text: "Finished.", calls: [] });
  vi.mocked(liveProvider).mockReturnValue({ step });

  const run = await invoke(workspace, [], "/permissions auto-edit\nUpdate the fixture.\nn\nn\n/quit\n");
  expect(run).toMatchObject({ exit: 0, stderr: "" });
  expect(run.stdout.match(/Approve\? \[y\/N\]/g)).toHaveLength(2);
  expect(run.stdout).toContain("Command: echo should-not-run");
  expect(run.stdout).toContain("echo/echo");
  expect(await readFile(join(workspace.cwd, "note.txt"), "utf8")).toBe("Allowed edit.\n");
  expect(await readFile(gitConfig, "utf8")).toBe(before);

  const results = step.mock.calls[1][0].messages.filter((message) => message.role === "tool");
  expect(results).toMatchObject([
    { id: "allowed-edit", result: { ok: true } },
    { id: "protected-edit", result: { ok: false } },
    { id: "shell", result: { ok: false, error: "Approval denied." } },
    { id: "mcp", result: { ok: false, error: "Approval denied." } },
  ]);
}, 15_000);

test("keeps local tools usable when an MCP server fails to start", async () => {
  const workspace = await fixture({
    mcp: { broken: { type: "stdio", command: process.execPath, args: ["-e", "process.exit(1)"], env: [] } },
  });
  const step = vi.fn<Provider["step"]>(async ({ messages }) => messages.at(-1)?.role === "user"
    ? { text: "", calls: [{ id: "read-" + messages.length, name: "read_file", input: { path: "AGENTS.md" } }] }
    : { text: "Read the fixture.", calls: [] });
  vi.mocked(liveProvider).mockReturnValue({ step });

  const run = await invoke(workspace, [], [
    "/plan Read the instructions.", "/mcp", "/permissions ask", "Read the instructions again.", "/mcp", "/quit", "",
  ].join("\n"));
  expect(run).toMatchObject({ exit: 0, stderr: "" });
  expect(run.stdout).toMatch(/broken: inactive[\s\S]*broken: unavailable:/);
  expect(run.stdout.match(/read_file completed/g)).toHaveLength(2);
  expect(step).toHaveBeenCalledTimes(4);
  expect(Object.keys(step.mock.calls[2][0].tools)).not.toContainEqual(expect.stringMatching(/^mcp_broken_/));
}, 15_000);

test.each(["xterm", "dumb"])("Ctrl+C abandons partial approval input under TERM=%s", async (term) => {
  vi.stubEnv("TERM", term);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const workspace = await fixture();
  const step = vi.fn<Provider["step"]>()
    .mockResolvedValueOnce({ text: "", calls: [
      { id: "create", name: "create_file", input: { path: "cancelled.txt", content: "The edit should be cancelled." } },
    ] })
    .mockResolvedValueOnce({ text: "Continued.", calls: [] });
  vi.mocked(liveProvider).mockReturnValue({ step });
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
  let stdout = "";
  let cancelling = false;
  output.on("data", (chunk) => {
    stdout += String(chunk);
    if (cancelling || !stdout.includes("Approve? [y/N]")) return;
    cancelling = true;
    setImmediate(() => {
      input.write("yes\u001b[D\u0003");
      input.end("Continue normally.\r/quit\r");
    });
  });
  const run = main([], {
    input, output, error: output, cwd: workspace.cwd, env: { ...process.env, YAH_HOME: workspace.home },
  });
  input.write("Try an edit.\r");
  expect(await run).toBe(0);
  expect(stdout).toContain("cancelled: Run ended.");
  expect(step).toHaveBeenCalledTimes(2);
  expect(step.mock.calls[1][0].messages.at(-1)).toEqual({
    role: "user", text: expect.stringMatching(/^User task:\nContinue normally\./),
  });
  await expect(readFile(join(workspace.cwd, "cancelled.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
}, 15_000);
