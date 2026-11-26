import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ModelStep, Provider, ToolResult } from "../types.js";

const exec = promisify(execFile);

export async function makeDemo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "yah-demo-"));
  await writeFile(join(dir, "math.mjs"), "export function add(left, right) {\n  return left - right;\n}\n");
  await writeFile(join(dir, "math.test.mjs"), [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    'import { add } from "./math.mjs";',
    'test("adds two numbers", () => assert.equal(add(2, 3), 5));',
    "",
  ].join("\n"));
  await exec("git", ["init", "--quiet", "--template="], { cwd: dir });
  await exec("git", ["add", "--", "math.mjs", "math.test.mjs"], { cwd: dir });
  await exec("git", ["-c", "user.name=YAH Demo", "-c", "user.email=demo@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Seed failing demo"], { cwd: dir });
  return dir;
}

const actions = [
  { name: "read_file", input: { path: "math.mjs" } },
  { name: "run_command", input: { command: "node --test math.test.mjs" } },
  { name: "edit_file", input: { path: "math.mjs", oldText: "return left - right;", newText: "return left + right;" } },
  { name: "run_command", input: { command: "node --test math.test.mjs" } },
];

export function demoProvider(): Provider {
  return {
    async step({ messages, onText }): Promise<ModelStep> {
      const from = messages.findLastIndex((message) => message.role === "user");
      const results = messages.slice(from + 1).flatMap((message) => message.role === "tool" ? [message.result] : []);
      const failed = results.find((result: ToolResult) => !result.ok);
      const lastResult = results.at(-1);
      const initialPassed = results.length === 2 && lastResult?.ok
        && (lastResult.value as { exitCode?: number } | null)?.exitCode === 0;
      const action = actions[results.length];
      if (!action || failed || initialPassed) {
        const code = lastResult?.ok ? (lastResult.value as { exitCode?: number } | null)?.exitCode : undefined;
        const text = failed ? "The demo stopped because a tool was denied or failed."
          : initialPassed ? "The test already passes."
          : code === 0 ? "Fixed addition and verified the test passes." : "The final test did not pass.";
        onText?.(text);
        return { text, calls: [] };
      }
      return { text: "", calls: [{ id: "demo-" + results.length, ...action }] };
    },
    async summarize(_system, transcript) { return transcript.slice(-1_000); },
  };
}
