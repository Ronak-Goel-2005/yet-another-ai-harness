import { lstat } from "node:fs/promises";
import { posix } from "node:path";
import { z } from "zod";
import { credentialNames } from "../config.js";
import type { Config } from "../config.js";
import type { PreparedTool, Tool, Tools } from "../types.js";
import { runCommand } from "./command.js";
import type { Workspace } from "./workspace.js";

export function defineTool<T>(
  kind: Tool["kind"], description: string, schema: z.ZodType<T>,
  prepare: (input: T, signal: AbortSignal) => Promise<PreparedTool>,
): Tool {
  return {
    kind, description, schema: z.toJSONSchema(schema),
    prepare: (input, signal) => prepare(schema.parse(input), signal),
  };
}

export async function directoryInstructions(workspace: Workspace, target: string): Promise<string[]> {
  const directories = posix.dirname(target.replaceAll("\\", "/")).split("/");
  const instructions: string[] = [];
  let path = "";
  for (const part of directories) {
    if (part === ".") continue;
    path = path ? path + "/" + part : part;
    try {
      const body = await workspace.read(path + "/AGENTS.md");
      instructions.push(path + "/AGENTS.md\n" + body.slice(0, 6_000));
    } catch {
      // A directory may have no applicable instructions.
    }
  }
  return instructions;
}

export function localTools(
  workspace: Workspace, config: Config, env: NodeJS.ProcessEnv, allowedChecks?: ReadonlySet<string>,
): Tools {
  const path = z.string().min(1).max(512);
  const text = z.string().max(512_000);
  const checkNames = Object.keys(config.checks).filter((name) => !allowedChecks || allowedChecks.has(name));
  const read = <T>(description: string, schema: z.ZodType<T>, run: (input: T) => Promise<unknown>) =>
    defineTool("read", description, schema, async (input) => ({
      preview: description,
      execute: () => run(input),
    }));
  const edit = <T extends Parameters<Workspace["prepareEdit"]>[0]>(
    description: string, schema: z.ZodType<T>,
  ) => defineTool("edit", description, schema, async (input) => {
    const action = await workspace.prepareEdit(input);
    return { preview: action.preview, execute: action.apply };
  });
  const command = (shell: string, cwd: string): PreparedTool => ({
    preview: "Directory: " + cwd + "\nCommand: " + shell,
    execute: async (signal) => ({
      ...await runCommand(shell, cwd, env, credentialNames(config), signal), command: shell, directory: cwd,
    }),
  });
  return {
    list_files: read("List up to 2000 visible workspace files.", z.object({}), async () => (await workspace.list()).slice(0, 2000)),
    search: read("Find literal text in workspace files.", z.object({ query: z.string().min(1).max(500) }), ({ query }) => workspace.search(query)),
    read_file: read("Read a UTF-8 file by line range and show applicable nested instructions.", z.object({
      path, from: z.number().int().positive().optional(), to: z.number().int().positive().optional(),
    }), async ({ path, from, to }) => ({
      path, text: await workspace.read(path, from, to), instructions: await directoryInstructions(workspace, path),
    })),
    create_file: edit("Create a new UTF-8 text file.", z.object({ path, content: text })),
    edit_file: edit("Replace an exact, unique match in an existing UTF-8 text file.", z.object({ path, oldText: text.min(1), newText: text })),
    delete_file: defineTool("edit", "Delete a UTF-8 text file.", z.object({ path }), async ({ path }) => {
      const action = await workspace.prepareEdit({ path, remove: true });
      return { preview: action.preview, execute: action.apply };
    }),
    git_diff: read("Inspect the current Git diff without changing files or the index.", z.object({}), () => workspace.diff()),
    run_command: defineTool("command", "Run a shell command after interactive approval.", z.object({
      command: z.string().min(1).max(4_000), directory: path.optional(),
    }), async ({ command: shell, directory }) => {
      const cwd = !directory || directory === "." ? workspace.root : await workspace.path(directory);
      if (!(await lstat(cwd)).isDirectory()) throw new Error("Command directory must be inside the workspace.");
      return command(shell, cwd);
    }),
    ...(checkNames.length ? {
      run_check: defineTool("check", "Run a named project check from user settings. Available: " + checkNames.join(", "),
        z.object({ name: allowedChecks ? z.enum(checkNames) : z.string() }), async ({ name }) => {
          if (!Object.hasOwn(config.checks, name)) throw new Error("Unknown named check.");
          return command(config.checks[name], workspace.root);
        }),
    } : {}),
  };
}
