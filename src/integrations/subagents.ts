import { z } from "zod";
import { runTurn } from "../agent.js";
import type { Config } from "../config.js";
import type { Policy } from "../permissions.js";
import { repositoryContext, systemPrompt } from "../prompt.js";
import { defineTool, localTools } from "../tools/index.js";
import type { Workspace } from "../tools/workspace.js";
import type { Provider, Tools } from "../types.js";

const task = z.string().trim().min(1).max(4_000);

function bounded(text: string, limit: number): string {
  return text.length > limit ? text.slice(0, limit) + "\n[output truncated]" : text;
}

export function subagentTools(
  workspace: Workspace, config: Config, env: NodeJS.ProcessEnv, model: string, getProvider: () => Provider,
): Tools {
  let remaining = 6;
  async function runWorker(target: Workspace, prompt: string, policy: Policy, signal: AbortSignal) {
    const system = systemPrompt(target, policy) + "\nYou are a sub-agent. Complete the delegated task and return concrete findings.";
    const result = await runTurn({
      provider: getProvider(), system, tools: localTools(target, config, env), policy, signal, history: [],
      prompt: await repositoryContext(target, prompt), maxSteps: 6, maxTools: 12,
    });
    return { ...result, task: prompt, model, message: result.message === undefined ? undefined : bounded(result.message, 8_000) };
  }

  function reserve(count: number): void {
    if (count > remaining) throw new Error("This turn has reached its six-sub-agent budget.");
    remaining -= count;
  }

  return {
    delegate: defineTool("read", "Run up to three independent read-only sub-agents in parallel. Give each a self-contained task.",
      z.object({ tasks: z.array(task).min(1).max(3) }), async ({ tasks }) => ({
        preview: tasks.join("\n"),
        execute: (signal) => {
          reserve(tasks.length);
          return Promise.all(tasks.map((prompt) => runWorker(workspace, prompt, { profile: "read-only" }, signal)));
        },
      })),
    delegate_edit: defineTool("delegate-edit", "Propose edits in a temporary Git worktree at committed HEAD. Returns a patch for review. Requires approval.",
      z.object({ task }), async ({ task: prompt }) => {
        const base = await workspace.head().catch(() => { throw new Error("Editing sub-agents require a committed HEAD."); });
        return {
          preview: "Run an editing sub-agent in a temporary worktree.\nCommit: " + base + "\nTask: " + prompt,
          execute: async (signal) => {
            reserve(1);
            return workspace.inWorktree(base, async (target) => {
              const result = await runWorker(target, prompt, { profile: "one-shot", allowEdits: true, checks: new Set() }, signal);
              return { ...result, base, patch: bounded(await target.diff(), 24_000) };
            });
          },
        };
      }),
  };
}
