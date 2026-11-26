import { execFile, spawn } from "node:child_process";

const outputLimit = 24_000;

export type CommandResult = {
  status: "exited" | "timeout" | "cancelled" | "failed";
  exitCode: number | null;
  output: string;
};

export async function runCommand(
  command: string, cwd: string, env: NodeJS.ProcessEnv, secrets: string[], signal: AbortSignal,
  timeout = 60_000,
): Promise<CommandResult> {
  signal.throwIfAborted();
  const windows = process.platform === "win32";
  const omit = new Set(secrets.map((name) => name.toUpperCase()));
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !omit.has(name.toUpperCase())));
  // A fresh PowerShell process otherwise reduces many native exit codes to 1.
  const winCommand = command + "\n$yahSuccess = $?\nif ($yahSuccess) { exit 0 }\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\nexit 1";
  const child = spawn(windows ? "powershell.exe" : "/bin/sh", windows
    ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(winCommand, "utf16le").toString("base64")]
    : ["-c", command], {
    cwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"], detached: !windows, windowsHide: true,
  });
  return await new Promise((resolve) => {
    let output = "";
    let truncated = false;
    let status: CommandResult["status"] = "exited";
    const collect = (chunk: string) => {
      truncated ||= chunk.length > outputLimit - output.length;
      output += chunk.slice(0, Math.max(0, outputLimit - output.length));
    };
    child.stdout.setEncoding("utf8").on("data", collect);
    child.stderr.setEncoding("utf8").on("data", collect);
    const stop = (reason: "timeout" | "cancelled") => {
      if (status !== "exited") return;
      status = reason;
      if (!child.pid) return;
      if (windows) {
        execFile("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, (error) => {
          if (error) child.kill();
        });
      } else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill();
        }
      }
    };
    const cancel = () => stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), timeout);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    child.once("error", (error) => {
      status = "failed";
      collect(error.message);
    });
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      resolve({ status, exitCode, output: truncated ? output + "\n[output truncated]" : output });
    });
  });
}
