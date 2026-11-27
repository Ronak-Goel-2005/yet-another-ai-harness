import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, onTestFinished, test, vi } from "vitest";
import { main } from "../src/cli.js";
import { liveProvider } from "../src/providers/live.js";
import { Sessions } from "../src/sessions.js";
import type { Message, Provider } from "../src/types.js";

vi.mock("../src/providers/live.js", () => ({ liveProvider: vi.fn() }));
vi.mock(import("../src/integrations/skills.js"), async (load) => {
  const { discoverSkills } = await load();
  return { discoverSkills: (workspace) => discoverSkills(workspace, join(workspace.root, "user-skills")) };
});

async function fixture(checks: Record<string, string> = {}) {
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
    checks,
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
  const workspace = await fixture({ verify: command, ungranted: "echo ungranted" });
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
