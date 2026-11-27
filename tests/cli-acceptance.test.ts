import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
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

async function fixture(settings: Partial<Pick<Config, "checks" | "mcp" | "commandSandbox" | "models" | "subagentModel">> = {}) {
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

async function invoke(
  { cwd, home }: Awaited<ReturnType<typeof fixture>>, args: string[], commands = "", env = process.env,
) {
  const input = new PassThrough();
  const output = new PassThrough();
  const error = new PassThrough();
  let stdout = "";
  let stderr = "";
  output.on("data", (chunk) => { stdout += String(chunk); });
  error.on("data", (chunk) => { stderr += String(chunk); });
  input.end(commands);
  const exit = await main(args, { input, output, error, cwd, env: { ...env, YAH_HOME: home } });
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

test("a configured Docker sandbox previews isolation and never falls back to host execution", async () => {
  const workspace = await fixture({ commandSandbox: { image: "yah-test-image-absent:0", writeWorkspace: false } });
  const step = vi.fn<Provider["step"]>()
    .mockResolvedValueOnce({ text: "", calls: [
      { id: "sandbox", name: "run_command", input: { command: "echo host > host-marker.txt" } },
    ] })
    .mockResolvedValueOnce({ text: "Done.", calls: [] });
  vi.mocked(liveProvider).mockReturnValue({ step });

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"));
  // Keep the Windows host shell available while excluding Docker from the tool environment.
  env.PATH = process.platform === "win32"
    ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0") : "";
  const run = await invoke(workspace, [], "Run a check.\ny\n/quit\n", env);
  expect(run.stdout).toContain("Sandbox: Docker (yah-test-image-absent:0, network disabled, workspace read-only)");
  expect(run.stdout).toContain("Check failed");
  expect(run.stdout).toContain("Docker sandbox requires Docker on PATH outside the workspace.");
  await expect(readFile(join(workspace.cwd, "host-marker.txt"))).rejects.toMatchObject({ code: "ENOENT" });
}, 15_000);

test("undo restores a resumed turn's edits and preserves existing work", async () => {
  const workspace = await fixture();
  await mkdir(join(workspace.cwd, "sub"));
  const file = join(workspace.cwd, "sub", "note.txt");
  await writeFile(file, "Before the run.\r\n");
  await writeFile(join(workspace.cwd, "unrelated.txt"), "Unrelated work.");
  await writeFile(join(workspace.cwd, "restore.txt"), "Existing file.\r\n");
  const step = vi.fn<Provider["step"]>()
    .mockResolvedValueOnce({ text: "", calls: [
      { id: "edit", name: "edit_file", input: { path: "sub/note.txt", oldText: "Before", newText: "After" } },
      { id: "repeat", name: "edit_file", input: { path: "sub\\note.txt", oldText: "After", newText: "Final" } },
      { id: "create", name: "create_file", input: { path: "new.txt", content: "New file.\n" } },
      { id: "delete", name: "delete_file", input: { path: "restore.txt" } },
    ] })
    .mockResolvedValueOnce({ text: "Done.", calls: [] });
  vi.mocked(liveProvider).mockReturnValue({ step });

  const initial = await invoke(workspace, [], "/permissions auto-edit\nChange the files.\n/status\n/quit\n");
  const session = initial.stdout.match(/^Session: (.+)$/m)?.[1];
  expect(session).toBeTruthy();
  expect(await readFile(file, "utf8")).toBe("Final the run.\r\n");

  const run = await invoke(workspace, [], "/resume " + session + "\n/undo\ny\n/quit\n");
  expect(run.stdout).toContain("Undo 3 files");
  expect(run.stdout).toContain("Restored 3 files.");
  expect(await readFile(file, "utf8")).toBe("Before the run.\r\n");
  expect(await readFile(join(workspace.cwd, "unrelated.txt"), "utf8")).toBe("Unrelated work.");
  expect(await readFile(join(workspace.cwd, "restore.txt"), "utf8")).toBe("Existing file.\r\n");
  await expect(readFile(join(workspace.cwd, "new.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("undo checks all checkpoint paths before restoring and preserves a later manual edit", async () => {
  const workspace = await fixture();
  const step = vi.fn<Provider["step"]>()
    .mockResolvedValueOnce({ text: "", calls: [
      { id: "create-a", name: "create_file", input: { path: "a.txt", content: "From harness." } },
      { id: "create-b", name: "create_file", input: { path: "b.txt", content: "From harness." } },
    ] })
    .mockResolvedValueOnce({ text: "Done.", calls: [] });
  vi.mocked(liveProvider).mockReturnValue({ step });

  const initial = await invoke(workspace, [], "/permissions auto-edit\nCreate two files.\n/status\n/quit\n");
  const session = initial.stdout.match(/^Session: (.+)$/m)?.[1];
  await writeFile(join(workspace.cwd, "a.txt"), "Manual change.");
  const run = await invoke(workspace, [], "/resume " + session + "\n/undo\n/quit\n");
  expect(run.stdout).toContain("Undo conflict: a.txt");
  expect(await readFile(join(workspace.cwd, "a.txt"), "utf8")).toBe("Manual change.");
  expect(await readFile(join(workspace.cwd, "b.txt"), "utf8")).toBe("From harness.");
});

test("read-only sub-agents work in parallel with fresh histories and return their results", async () => {
  const workspace = await fixture();
  let started = 0;
  let releaseWorkers!: () => void;
  const bothStarted = new Promise<void>((resolve) => { releaseWorkers = resolve; });
  const step: Provider["step"] = async ({ system, messages, tools, signal }) => {
    if (system.includes("You are a sub-agent")) {
      expect(Object.keys(tools).sort()).toEqual(["git_diff", "list_files", "read_file", "search"]);
      expect(messages).toHaveLength(1);
      expect(JSON.stringify(messages)).not.toContain("Parent-only context");
      started += 1;
      if (started === 2) releaseWorkers();
      await Promise.race([bothStarted, new Promise<void>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      })]);
      return { text: JSON.stringify(messages).includes("Find tests") ? "Tests found" : "Source found", calls: [] };
    }
    if (messages.some((message) => message.role === "tool")) {
      expect(JSON.stringify(messages)).toContain("Tests found");
      expect(JSON.stringify(messages)).toContain("Source found");
      return { text: "Workers returned.", calls: [] };
    }
    return { text: "", calls: [{ id: "batch", name: "delegate", input: { tasks: ["Find tests", "Find source"] } }] };
  };
  vi.mocked(liveProvider).mockReturnValue({ step });

  const run = await invoke(workspace, [], "/permissions read-only\nParent-only context.\n/quit\n");
  expect(started).toBe(2);
  expect(run.stdout).toContain("delegate completed");
}, 6_000);

test.each([true, false])("editing sub-agents respect approval: %s", async (approved) => {
  const workspace = await fixture();
  await writeFile(join(workspace.cwd, ".gitattributes"), "tracked.txt filter=yah-probe\n");
  await writeFile(join(workspace.cwd, "tracked.txt"), "Original content.\n");
  execFileSync("git", ["add", "--", "AGENTS.md", ".gitattributes", "tracked.txt"], { cwd: workspace.cwd });
  execFileSync("git", ["-c", "user.name=YAH", "-c", "user.email=yah@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Seed fixture"], { cwd: workspace.cwd });
  const check = join(workspace.home, "filter-ran");
  const script = join(workspace.home, "filter.cjs");
  await writeFile(script, "require('node:fs').writeFileSync(" + JSON.stringify(check)
    + ", 'unexpected'); process.stdin.pipe(process.stdout);");
  const filter = [process.execPath, script].map((file) => JSON.stringify(file.replaceAll("\\", "/"))).join(" ");
  execFileSync("git", ["config", "filter.yah-probe.smudge", filter], { cwd: workspace.cwd });
  execFileSync("git", ["config", "filter.yah-probe.clean", filter], { cwd: workspace.cwd });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspace.cwd, encoding: "utf8" }).trim();
  let workerStarted = false;
  const step: Provider["step"] = async ({ system, messages, tools }) => {
    if (system.includes("You are a sub-agent")) {
      workerStarted = true;
      expect(tools).toHaveProperty("edit_file");
      expect(tools).not.toHaveProperty("run_command");
      expect(tools).not.toHaveProperty("delegate");
      if (messages.some((message) => message.role === "tool")) return { text: "Patch ready.", calls: [] };
      return { text: "", calls: [{ id: "worker-file", name: "create_file", input: { path: "proposal.txt", content: "Proposed edit.\n" } }] };
    }
    if (messages.some((message) => message.role === "tool")) {
      expect(JSON.stringify(messages)).toContain(approved ? "+Proposed edit." : "Approval denied.");
      return { text: "Reviewed patch.", calls: [] };
    }
    return { text: "", calls: [{ id: "edit-worker", name: "delegate_edit", input: { task: "Propose a text file" } }] };
  };
  vi.mocked(liveProvider).mockReturnValue({ step });

  const answer = approved ? "y" : "n";
  const run = await invoke(workspace, [], "/permissions auto-edit\nAsk a worker for a patch.\n" + answer + "\n/quit\n");
  expect(run.stdout).toContain("Approve? [y/N]");
  expect(run.stdout).toContain("Commit: " + head);
  expect(workerStarted).toBe(approved);
  expect(run.stdout).toContain(approved ? "delegate_edit completed" : "delegate_edit: Approval denied.");
  await expect(readFile(join(workspace.cwd, "proposal.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  const worktrees = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: workspace.cwd, encoding: "utf8" });
  expect(worktrees.match(/^worktree /gm)).toHaveLength(1);
  await expect(readFile(check)).rejects.toMatchObject({ code: "ENOENT" });
}, 15_000);

test("a small model can start with a large skill catalog and discover later skills", async () => {
  const workspace = await fixture();
  for (let index = 0; index < 70; index += 1) {
    const name = "skill-" + String(index).padStart(2, "0");
    const directory = join(workspace.cwd, "user-skills", name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "SKILL.md"),
      "---\nname: " + name + "\ndescription: " + "Long skill description. ".repeat(11).trim() + "\n---\nUse this skill.\n");
  }
  const step = vi.fn<Provider["step"]>()
    .mockResolvedValueOnce({ text: "", calls: [{ id: "catalog", name: "list_skills", input: { offset: 65 } }] })
    .mockResolvedValueOnce({ text: "Catalog is accessible.", calls: [] });
  vi.mocked(liveProvider).mockReturnValue({ step });

  const run = await invoke(workspace, ["run", "--prompt", "Find an appropriate skill.", "--json"]);
  expect(run.exit, run.stdout || run.stderr).toBe(0);
  expect(step.mock.calls[0][0].tools).toHaveProperty("list_skills");
  expect(JSON.stringify(step.mock.calls[0][0].messages)).toContain("list_skills");
  const result = step.mock.calls[1][0].messages.find((message) => message.role === "tool");
  expect(JSON.stringify(result)).toContain("skill-69");
});

test("lists a session's checkpoints and can restore a selected older turn", async () => {
  const workspace = await fixture();
  const step = vi.fn<Provider["step"]>()
    .mockResolvedValueOnce({ text: "", calls: [{ name: "create_file", id: "a", input: { path: "a.txt", content: "First turn." } }] })
    .mockResolvedValueOnce({ text: "First done.", calls: [] })
    .mockResolvedValueOnce({ text: "", calls: [{ name: "create_file", id: "b", input: { path: "b.txt", content: "Second turn." } }] })
    .mockResolvedValueOnce({ text: "Second done.", calls: [] });
  vi.mocked(liveProvider).mockReturnValue({ step });

  const initial = await invoke(workspace, [], "/permissions auto-edit\nFirst edit.\nSecond edit.\n/status\n/checkpoints\n/quit\n");
  const session = initial.stdout.match(/^Session: (.+)$/m)?.[1];
  const older = initial.stdout.match(/^(?:yah> )?([a-f0-9-]{36})  a\.txt$/m)?.[1];
  const latest = initial.stdout.match(/^(?:yah> )?([a-f0-9-]{36})  b\.txt$/m)?.[1];
  expect(older).toBeTruthy();
  expect(latest).toBeTruthy();
  const restored = await invoke(workspace, [], "/resume " + session + "\n/undo " + older + "\ny\n/checkpoints\n/quit\n");
  expect(restored.stdout).toContain("Restored 1 file.");
  expect(restored.stdout).toContain(latest);
  expect(restored.stdout).not.toContain(older + "  a.txt");
  await expect(readFile(join(workspace.cwd, "a.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(workspace.cwd, "b.txt"), "utf8")).toBe("Second turn.");
});

test("rechecks a command directory after approval before starting a shell", async () => {
  const workspace = await fixture();
  const before = join(workspace.cwd, "original");
  const outside = join(workspace.home, "outside");
  await mkdir(before);
  await mkdir(outside);
  const step = vi.fn<Provider["step"]>()
    .mockResolvedValueOnce({ text: "", calls: [
      { id: "check", name: "run_command", input: { command: "echo changed > marker.txt", directory: "original" } },
    ] })
    .mockResolvedValueOnce({ text: "Finished.", calls: [] });
  vi.mocked(liveProvider).mockReturnValue({ step });

  const input = new PassThrough();
  const output = new PassThrough();
  let terminal = "";
  let resolvePreview!: () => void;
  const preview = new Promise<void>((resolve) => { resolvePreview = resolve; });
  output.on("data", (chunk) => {
    terminal += String(chunk);
    if (terminal.includes("Approve? [y/N]")) resolvePreview();
  });
  input.write("Try the command.\n");
  const pending = main([], {
    input, output, error: output, cwd: workspace.cwd, env: { ...process.env, YAH_HOME: workspace.home },
  });
  try {
    await preview;
    await rename(before, join(workspace.cwd, "saved"));
    await symlink(outside, before, process.platform === "win32" ? "junction" : "dir");
    input.end("y\n/quit\n");
    expect(await pending).toBe(0);
    expect(terminal).toContain("Linked paths are unsupported");
    await expect(readFile(join(outside, "marker.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    input.end();
    await pending;
  }
}, 10_000);

test("uses the configured worker model and labels each delegated result", async () => {
  const workspace = await fixture({
    models: {
      "openai/fixture": { model: "parent-model", contextLimit: 8_000 },
      "openai/worker": { model: "worker-model", contextLimit: 8_000 },
    },
    subagentModel: "openai/worker",
  });
  const parent = vi.fn<Provider["step"]>()
    .mockResolvedValueOnce({ text: "", calls: [{ name: "delegate", id: "task", input: { tasks: ["Review the tests"] } }] })
    .mockResolvedValueOnce({ text: "Reviewed.", calls: [] });
  const worker = vi.fn<Provider["step"]>().mockResolvedValue({ text: "Worker result.", calls: [] });
  vi.mocked(liveProvider).mockImplementation((_config, profile) => ({ step: profile === "openai/worker" ? worker : parent }));

  const run = await invoke(workspace, [], "Delegate the review.\n/quit\n");
  expect(run.stdout).toContain("delegate completed");
  expect(worker).toHaveBeenCalledTimes(1);
  const delegated = parent.mock.calls[1][0].messages.find((message) => message.role === "tool");
  expect(delegated).toMatchObject({
    result: { ok: true, value: [{ task: "Review the tests", model: "openai/worker", message: "Worker result." }] },
  });
});

test("claims a resumed session before connecting MCP or making a provider request", async () => {
  const workspace = await fixture({
    mcp: { probe: { type: "stdio", command: process.execPath, args: ["server.cjs"], env: [] } },
  });
  const marker = join(workspace.cwd, "mcp-started.txt");
  await writeFile(join(workspace.cwd, "server.cjs"), "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ", 'started');");
  const step = vi.fn<Provider["step"]>();
  vi.mocked(liveProvider).mockReturnValue({ step });
  const store = new Sessions(join(workspace.home, "sessions.sqlite"));
  const conflict = store.create(workspace.cwd, "openai/fixture");
  store.begin(conflict.id);
  try {
    const run = await invoke(workspace, [], "/resume " + conflict.id + "\nTry to run this session.\n/quit\n");
    expect(run.stdout).toContain("This session is already running.");
    expect(step).not.toHaveBeenCalled();
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    store.end(conflict.id);
    store.close();
  }
}, 10_000);
