#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runTurn } from "./agent.js";
import { commandHelp, parseCommand } from "./commands.js";
import { loadConfig } from "./config.js";
import type { Config } from "./config.js";
import { demoProvider, makeDemo } from "./demo/fixture.js";
import { McpConnections } from "./integrations/mcp.js";
import { discoverSkills } from "./integrations/skills.js";
import { subagentTools } from "./integrations/subagents.js";
import { profiles } from "./permissions.js";
import type { Policy, Profile } from "./permissions.js";
import { compactContext, repositoryContext, systemPrompt } from "./prompt.js";
import { liveProvider } from "./providers/live.js";
import { Sessions } from "./sessions.js";
import type { Session } from "./sessions.js";
import { Terminal, safeTerminal } from "./terminal.js";
import { localTools } from "./tools/index.js";
import type { CommandResult } from "./tools/command.js";
import { sandboxLabel } from "./tools/sandbox.js";
import { Workspace } from "./tools/workspace.js";
import { errorText } from "./types.js";
import type { Message, Tools } from "./types.js";

const version = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
const scripted = "scripted/demo";
type IO = { input: Readable; output: Writable; error: Writable; cwd?: string; env: NodeJS.ProcessEnv };
type Runtime = { workspace: Workspace; config: Config; sessions: Sessions; env: NodeJS.ProcessEnv };

const help = "Usage: yah | yah demo | yah run --prompt <task> [--model <provider/model>] [--json]\n"
  + "One-shot grants: --allow-edits, --allow-check <name> (repeatable)\n";

function providerFor(runtime: Runtime, model: string | null) {
  if (model === scripted) return demoProvider();
  if (!model) throw new Error("Configure a model in " + join(runtime.config.home, "config.json") + " or try yah demo.");
  return liveProvider(runtime.config, model, runtime.env);
}

function isEdit(message: Message): message is Extract<Message, { role: "tool" }> {
  return message.role === "tool" && message.result.ok && ["edit_file", "create_file", "delete_file"].includes(message.name);
}

type RecordedCheck = CommandResult & { command?: string; directory?: string; historical: boolean };

function checks(messages: Message[]): RecordedCheck[] {
  const lastEdit = messages.findLastIndex((message) => isEdit(message)
    || (message.role === "user" && Boolean(message.restoredPaths?.length)));
  return messages.flatMap((message, index) => {
    if (message.role !== "tool" || !message.result.ok || !["run_command", "run_check"].includes(message.name)) return [];
    return [{ ...message.result.value as CommandResult, historical: index < lastEdit }];
  });
}

function editedPaths(messages: Message[]): string[] {
  return [...new Set(messages.flatMap((message) => {
    if (!isEdit(message) || !message.result.ok) return [];
    return [(message.result.value as { path: string }).path];
  }))];
}

function checkLabel(check: CommandResult): string {
  return check.status === "exited" ? "Check exited with code " + check.exitCode : "Check " + check.status;
}

async function execute(
  runtime: Runtime, session: Session, prompt: string, policy: Policy, signal: AbortSignal,
  options: { terminal?: Terminal; mcp?: McpConnections } = {},
) {
  const { workspace, sessions } = runtime;
  sessions.begin(session.id);
  try {
    const provider = providerFor(runtime, session.model);
    const contextLimit = session.model === scripted ? 32_000 : runtime.config.models[session.model!].contextLimit;
    const history = sessions.history(session.id);
    const start = history.length;
    const sandbox = runtime.config.commandSandbox;
    const system = systemPrompt(workspace, policy) + (sandbox
      ? "\nShell commands and named checks use a Linux Docker sandbox. Write commands for /bin/sh." : "");
    const skills = await discoverSkills(workspace);
    const allowedChecks = policy.profile === "one-shot" ? policy.checks : undefined;
    const turnId = randomUUID();
    const tools: Tools = localTools(workspace, runtime.config, runtime.env, allowedChecks,
      (edit) => sessions.recordEdit(session.id, turnId, edit));
    if (options.terminal && session.model !== scripted) {
      const workerProfile = runtime.config.subagentModel ?? session.model!;
      const workerProvider = () => workerProfile === session.model ? provider : providerFor(runtime, workerProfile);
      Object.assign(tools, subagentTools(workspace, runtime.config, runtime.env, workerProfile, workerProvider));
    }
    if (skills.tool) tools.load_skill = skills.tool;
    if (skills.list) tools.list_skills = skills.list;
    if (options.mcp && policy.profile !== "read-only" && policy.profile !== "one-shot") {
      Object.assign(tools, await options.mcp.tools(signal));
    }
    const { terminal } = options;
    let streaming = false;
    const turn = await runTurn({
      provider, system, history, tools, policy, signal,
      prompt: await repositoryContext(workspace, prompt, skills.catalog, contextLimit),
      modelContext: (messages, abort) => compactContext(sessions, session.id, messages, provider, system, contextLimit, abort),
      onText: (delta) => {
        if (!streaming) terminal?.write("\n");
        streaming = true;
        terminal?.write(delta);
      },
      onMessage: (message) => {
        sessions.append(session.id, message);
        if (streaming && message.role === "assistant") {
          terminal?.write("\n");
          streaming = false;
        }
        if (message.role !== "tool") return;
        const check = checks([message])[0];
        if (check) terminal?.write(checkLabel(check) + "\n" + check.output + "\n");
        else if (!message.result.ok) terminal?.write(message.name + ": " + message.result.error + "\n");
        else terminal?.write(message.name + " completed\n");
      },
      confirm: terminal && (async ({ name, preview }, abort) => {
        terminal.write("\n" + name + "\n" + preview + "\n");
        const answer = await terminal.read("Approve? [y/N] ", abort);
        const approved = /^y(es)?$/i.test(answer?.trim() ?? "");
        sessions.recordApproval(session.id, name, approved);
        return approved;
      }),
    });
    const actions = history.slice(start);
    return { ...turn, model: session.model, editedPaths: editedPaths(actions), checks: checks(actions) };
  } finally {
    sessions.end(session.id);
  }
}

async function interactive(runtime: Runtime, io: IO, model?: string): Promise<number> {
  const { sessions, workspace } = runtime;
  let session = sessions.create(workspace.root, model ?? runtime.config.defaultModel);
  let active: AbortController | undefined;
  const terminal = new Terminal(io.input, io.output);
  const mcp = new McpConnections(runtime.config.mcp, runtime.env, workspace.root);
  terminal.onInterrupt = () => {
    if (active) active.abort();
    else terminal.write("\n");
  };
  terminal.write("Yet Another Harness\nWorkspace: " + workspace.root + "\nType /help for commands.\n");
  const run = async (prompt: string) => {
    active = new AbortController();
    try {
      const outcome = await execute(runtime, session, prompt, { profile: session.profile }, active.signal, { terminal, mcp });
      if (outcome.reason !== "completed") terminal.write(outcome.reason + ": " + (outcome.message ?? "Run ended.") + "\n");
    } finally {
      active = undefined;
    }
  };
  const undo = async (turn?: string) => {
    if (session.profile === "read-only") throw new Error("Undo requires an editing permission profile.");
    sessions.begin(session.id);
    active = new AbortController();
    try {
      const checkpoint = sessions.checkpoint(session.id, turn);
      if (!checkpoint) {
        terminal.write(turn ? "Checkpoint was not found in this session.\n" : "No file-edit checkpoint in this session.\n");
        return;
      }
      const { actions, paths } = await workspace.prepareUndo(checkpoint.edits);
      if (paths.length) {
        terminal.write("Undo " + paths.length + (paths.length === 1 ? " file:\n" : " files:\n") + paths.join("\n") + "\n");
        const preview = actions.map((action) => action.preview).join("\n");
        terminal.write(preview.slice(0, 80_000) + (preview.length > 80_000 ? "\n[preview truncated]\n" : "\n"));
        const reply = await terminal.read("Approve undo? [y/N] ", active.signal);
        const approved = /^y(es)?$/i.test(reply?.trim() ?? "");
        sessions.recordApproval(session.id, "undo", approved);
        if (!approved || active.signal.aborted) return;
        // Recheck every path after approval, including files later in the checkpoint.
        const current = await workspace.prepareUndo(checkpoint.edits);
        if (current.paths.join("\0") !== paths.join("\0")) {
          throw new Error("The undo preview changed. Run /undo again to review it.");
        }
        for (const action of current.actions) {
          active.signal.throwIfAborted();
          await action.apply();
        }
      }
      sessions.completeUndo(session.id, checkpoint.turn, paths);
      terminal.write("Restored " + paths.length + (paths.length === 1 ? " file.\n" : " files.\n"));
    } finally {
      active = undefined;
      sessions.end(session.id);
    }
  };
  try {
    for (;;) {
      const line = (await terminal.read("yah> "))?.trim();
      if (line === undefined) return 0;
      if (!line) continue;
      try {
        if (!line.startsWith("/")) {
          await run(line);
          continue;
        }
        const { name, argument, verb } = parseCommand(line);
        switch (name) {
          case "help":
            terminal.write(commandHelp() + "\n");
            break;
          case "quit":
            return 0;
          case "model":
            if (argument) {
              providerFor(runtime, argument);
              session.model = argument;
              sessions.update(session);
            }
            terminal.write("Model: " + (session.model ?? "none")
              + "\nConfigured: " + (Object.keys(runtime.config.models).join(", ") || "none") + "\n");
            break;
          case "plan":
          case "permissions": {
            const aliases = { plan: "read-only", edit: "ask" };
            const requested = name === "plan" ? "read-only" : aliases[argument as keyof typeof aliases] ?? argument;
            if (requested) {
              if (!profiles.includes(requested as Profile)) throw new Error("Use read-only, ask, or auto-edit.");
              session.profile = requested as Profile;
              sessions.update(session);
              if (session.profile === "read-only") await mcp.close();
            }
            const edit = session.profile === "read-only" ? "deny" : session.profile === "ask" ? "ask" : "allow";
            const external = session.profile === "read-only" ? "deny" : "ask";
            terminal.write("Permissions: " + session.profile + " | reads: allow | edits: " + edit + " | commands and MCP: " + external + "\n");
            if (name === "plan" && argument) await run(argument);
            break;
          }
          case "status": {
            const history = sessions.history(session.id);
            const latest = checks(history).at(-1);
            const tokenUsage = history.flatMap((message) => message.role === "assistant" && message.usage ? [message.usage] : []);
            terminal.write("Workspace: " + workspace.root + "\nSession: " + session.id + "\nModel: "
              + (session.model ?? "none") + "\nPermissions: " + session.profile + "\n");
            const sandbox = runtime.config.commandSandbox;
            if (sandbox) terminal.write("Sandbox: " + sandboxLabel(sandbox) + "\n");
            if (latest) terminal.write("Last recorded " + checkLabel(latest).toLowerCase()
              + (latest.historical ? " (before later edits)" : "") + "\n");
            if (tokenUsage.some((usage) => usage.input !== undefined || usage.output !== undefined)) {
              const input = tokenUsage.reduce((total, usage) => total + (usage.input ?? 0), 0);
              const output = tokenUsage.reduce((total, usage) => total + (usage.output ?? 0), 0);
              terminal.write("Reported tokens: " + input + " input, " + output + " output\n");
            }
            break;
          }
          case "new":
            session = sessions.create(workspace.root, model ?? runtime.config.defaultModel);
            terminal.write("New session: " + session.id + "\n");
            break;
          case "resume":
            if (argument) {
              const selected = sessions.open(argument, workspace.root);
              if (!selected) throw new Error("Session was not found in this workspace.");
              session = selected;
              if (session.profile === "read-only") await mcp.close();
              terminal.write("Resumed: " + session.id + " (" + session.profile + ")\n");
              const last = sessions.history(session.id).findLast((message) => message.role === "assistant" && message.text);
              if (last?.role === "assistant") terminal.write(last.text + "\n");
            } else {
              for (const entry of sessions.list(workspace.root)) {
                terminal.write(entry.id + "  " + entry.created + "  " + (entry.model ?? "no model") + "\n");
              }
            }
            break;
          case "compact": {
            sessions.begin(session.id);
            try {
              const provider = providerFor(runtime, session.model);
              await compactContext(sessions, session.id, sessions.history(session.id), provider,
                systemPrompt(workspace, { profile: session.profile }),
                session.model === scripted ? 32_000 : runtime.config.models[session.model!].contextLimit,
                AbortSignal.timeout(60_000), true);
              terminal.write("Context reviewed for compaction. The full transcript is retained.\n");
            } finally {
              sessions.end(session.id);
            }
            break;
          }
          case "diff": {
            const paths = editedPaths(sessions.history(session.id));
            if (paths.length) terminal.write("Harness edits: " + paths.join(", ") + "\n");
            terminal.write(await workspace.diff() + "\n");
            break;
          }
          case "checkpoints": {
            const checkpoints = sessions.listCheckpoints(session.id);
            terminal.write(checkpoints.length ? checkpoints.map(({ turn, paths }) => turn + "  " + paths.join(", ")).join("\n") + "\n"
              : "No file-edit checkpoint in this session.\n");
            break;
          }
          case "undo":
            await undo(argument || undefined);
            break;
          case "mcp":
            terminal.write(mcp.status() + "\n");
            break;
          default:
            terminal.write("Unknown command /" + verb + ". Type /help.\n");
        }
      } catch (error) {
        terminal.write(errorText(error) + "\n");
      }
    }
  } finally {
    terminal.close();
    await mcp.close();
  }
}

export async function main(args: string[], io: IO): Promise<number> {
  if (args[0] === "--version") {
    io.output.write(version + "\n");
    return 0;
  }
  if (args[0] === "--help" || args[0] === "-h") {
    io.output.write(help);
    return 0;
  }
  try {
    const { values, positionals } = parseArgs({
      args, allowPositionals: true,
      options: {
        prompt: { type: "string" }, model: { type: "string" }, json: { type: "boolean" },
        "allow-edits": { type: "boolean" }, "allow-check": { type: "string", multiple: true },
      },
    });
    const mode = positionals[0];
    if (positionals.length > 1 || (mode && mode !== "run" && mode !== "demo")) throw new Error(help);
    if (mode === "run" && !values.prompt?.trim()) throw new Error("yah run requires --prompt <task>.");
    const config = await loadConfig(io.env);
    const directory = mode === "demo" ? await makeDemo() : io.cwd ?? process.cwd();
    const workspace = await Workspace.open(directory);
    if (mode === "demo") io.output.write("Demo workspace: " + safeTerminal(workspace.root) + "\n");
    const sessions = new Sessions(join(config.home, "sessions.sqlite"));
    const runtime = { workspace, config, sessions, env: io.env };
    try {
      if (mode !== "run") return await interactive(runtime, io, mode === "demo" ? scripted : values.model);
      const allowedChecks = new Set(values["allow-check"] ?? []);
      for (const check of allowedChecks) if (!Object.hasOwn(config.checks, check)) throw new Error("Unknown named check: " + check);
      const session = sessions.create(workspace.root, values.model ?? config.defaultModel);
      const controller = new AbortController();
      const cancel = () => controller.abort();
      process.once("SIGINT", cancel);
      try {
        const output = await execute(runtime, session, values.prompt!, {
          profile: "one-shot", allowEdits: values["allow-edits"] ?? false, checks: allowedChecks,
        }, controller.signal);
        io.output.write(values.json ? JSON.stringify(output) + "\n" : safeTerminal(output.message ?? output.reason) + "\n");
        return output.reason === "completed" ? 0 : output.reason === "cancelled" ? 130 : 1;
      } finally {
        process.removeListener("SIGINT", cancel);
      }
    } finally {
      sessions.close();
    }
  } catch (error) {
    io.error.write(safeTerminal(errorText(error)) + "\n");
    return 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2), {
    input: process.stdin, output: process.stdout, error: process.stderr, env: process.env,
  });
}
