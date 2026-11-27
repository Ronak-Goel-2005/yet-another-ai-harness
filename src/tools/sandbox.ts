import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdtemp, realpath, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, sep } from "node:path";
import type { Config } from "../config.js";
import { commandEnvironment, runProcess } from "./command.js";
import type { CommandResult } from "./command.js";

type Sandbox = NonNullable<Config["commandSandbox"]>;
const controlTimeout = 10_000;

export function sandboxLabel(sandbox: Sandbox): string {
  return "Docker (" + sandbox.image + ", network disabled, workspace "
    + (sandbox.writeWorkspace ? "writable" : "read-only") + ")";
}

function failed(output: string): CommandResult {
  return { status: "failed", exitCode: null, output };
}

function sandboxControlFailure(result: CommandResult, operation: string): CommandResult {
  if (result.status === "timeout" || result.status === "cancelled") return result;
  return failed("Docker sandbox " + operation + " failed.\n" + result.output);
}

function outside(root: string, file: string): boolean {
  const path = relative(root, file);
  return isAbsolute(path) || path === ".." || path.startsWith(".." + sep);
}

async function findDocker(root: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const search = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
  const executable = process.platform === "win32" ? "docker.exe" : "docker";
  for (const entry of search.split(delimiter)) {
    const directory = entry.replace(/^"(.*)"$/, "$1");
    if (!isAbsolute(directory)) continue;
    try {
      const file = await realpath(join(directory, executable));
      if (!outside(root, file)) continue;
      await access(file, constants.X_OK);
      return file;
    } catch {
      // Continue searching the user's PATH for the Docker CLI.
    }
  }
  return undefined;
}

export async function runSandboxedCommand(
  sandbox: Sandbox, command: string, root: string, cwd: string, env: NodeJS.ProcessEnv,
  secrets: string[], signal: AbortSignal,
): Promise<CommandResult> {
  const directory = relative(root, cwd);
  const resolvedCwd = await realpath(cwd).catch(() => "");
  const resolvedRoot = await realpath(root).catch(() => "");
  if (outside(root, cwd) || resolvedRoot !== root || !resolvedCwd || outside(root, resolvedCwd)) {
    return failed("Docker sandbox requires a directory inside the workspace.");
  }

  const discoveryEnv = commandEnvironment(env, secrets);
  const docker = await findDocker(root, discoveryEnv);
  if (!docker) return failed("Docker sandbox requires Docker on PATH outside the workspace.");
  const found = await runProcess(docker, ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
    root, discoveryEnv, signal, controlTimeout);
  if (found.status !== "exited" || found.exitCode !== 0) return sandboxControlFailure(found, "context lookup");
  const endpoint = found.output.trim();
  const localEndpoint = process.platform === "win32"
    ? /^npipe:\/\/\/\/\.\/pipe\/[A-Za-z0-9_.-]+$/
    : /^unix:\/\/\/[^\r\n]+$/;
  if (!localEndpoint.test(endpoint)) return failed("Docker sandbox requires a local Docker Engine socket.");

  // An empty client configuration prevents Docker from injecting configured proxy credentials.
  const dockerConfig = await mkdtemp(join(tmpdir(), "yah-docker-"));
  const dockerEnv = commandEnvironment(discoveryEnv, [
    "DOCKER_CONTEXT", "DOCKER_HOST", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "DOCKER_API_VERSION",
  ]);
  const base = ["--config", dockerConfig, "--host", endpoint];
  const container = "yah-" + randomUUID();
  const source = '"source=' + root.replaceAll('"', '""') + '"';
  const mount = ["type=bind", source, "target=/workspace", "bind-recursive=disabled",
    ...(sandbox.writeWorkspace ? [] : ["readonly"])].join(",");
  const workdir = directory ? "/workspace/" + directory.split(sep).join("/") : "/workspace";
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  const cleanupSignal = new AbortController().signal;
  let created = false;
  try {
    if (signal.aborted) return { status: "cancelled", exitCode: null, output: "" };
    // Finish creating the named container before honoring an abort, so cleanup can find it.
    const setup = await runProcess(docker, [...base, "container", "create",
      "--name", container, "--pull", "never", "--network", "none", "--read-only",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "256",
      "--tmpfs", "/tmp:rw,nosuid,nodev,size=512m", "--env", "HOME=/tmp",
      "--mount", mount, "--workdir", workdir, "--entrypoint", "/bin/sh",
      ...(uid !== undefined && gid !== undefined ? ["--user", uid + ":" + gid] : []),
      sandbox.image, "-c", command,
    ], root, dockerEnv, cleanupSignal, controlTimeout);
    created = setup.status === "exited" && setup.exitCode === 0;
    if (signal.aborted) return { status: "cancelled", exitCode: null, output: setup.output };
    if (!created) return sandboxControlFailure(setup, "setup");
    return await runProcess(docker, [...base, "container", "start", "--attach", container],
      root, dockerEnv, signal, 60_000);
  } finally {
    try {
      if (created) {
        const cleanup = await runProcess(docker, [...base, "container", "rm", "--force", "--volumes", container],
          root, dockerEnv, cleanupSignal, controlTimeout);
        if (cleanup.exitCode !== 0) {
          throw new Error("Docker sandbox cleanup failed for container " + container + ".\n" + cleanup.output);
        }
      }
    } finally {
      await rmdir(dockerConfig).catch(() => {});
    }
  }
}
