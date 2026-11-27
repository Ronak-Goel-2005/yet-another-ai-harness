import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify, TextDecoder } from "node:util";
import { createTwoFilesPatch } from "diff";

const exec = promisify(execFile);
const maxFileSize = 512 * 1024;
const maxDiffSize = 80_000;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type EditInput = { path: string } & (
  { content: string } | { oldText: string; newText: string } | { remove: true }
);

export type FileState = { text: string | null; mode: number };
export type CheckpointEdit = { path: string; before: FileState; after: FileState };
export type RecordedEdit = CheckpointEdit & { applied: boolean };

function sameState(left: FileState, right: FileState): boolean {
  return left.text === right.text && (left.text === null || left.mode === right.mode);
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function pathParts(path: string): string[] {
  const parts = path.replaceAll("\\", "/").split("/");
  if (parts.some((part) => {
    const name = part.toLowerCase();
    return !name || name === "." || name === ".." || name === ".git"
      || name === ".env" || name.startsWith(".env.") || name === ".npmrc"
      || name === ".netrc" || /^(id_(rsa|dsa|ecdsa|ed25519)|.*\.(key|pem|pfx|p12))$/.test(name)
      || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/.test(name)
      || /[\x00-\x1f<>:"|?*]/.test(part) || /[. ]$/.test(part);
  })) throw new Error("Path is outside the allowed workspace or protected: " + path);
  return parts;
}

function textOf(bytes: Buffer): string {
  if (bytes.includes(0)) throw new Error("Binary files are unsupported.");
  return decoder.decode(bytes);
}

export class Workspace {
  private constructor(readonly root: string) {}

  static async open(cwd: string): Promise<Workspace> {
    try {
      const { stdout } = await exec("git", ["-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"], { cwd });
      return new Workspace(await realpath(stdout.trimEnd()));
    } catch {
      throw new Error("Open the harness from a Git working tree.");
    }
  }

  private async git(args: string[]): Promise<string> {
    return (await exec("git", ["-c", "core.fsmonitor=false", ...args], {
      cwd: this.root, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
    })).stdout;
  }

  async path(path: string, allowMissing = false): Promise<string> {
    const parts = pathParts(path);
    let resolved = this.root;
    for (const [index, part] of parts.entries()) {
      resolved = join(resolved, part);
      try {
        const stat = await lstat(resolved);
        if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) {
          throw new Error("Linked paths are unsupported: " + path);
        }
        if (index !== parts.length - 1 && !stat.isDirectory()) {
          throw new Error("Path parent is not a directory: " + path);
        }
      } catch (error) {
        if (!(allowMissing && missing(error))) throw error;
      }
    }
    return resolved;
  }

  private async file(path: string, allowMissing = false, listed = false) {
    const absolute = await this.path(path, allowMissing);
    if (!listed) {
      try {
        await this.git(["check-ignore", "-q", "--", path]);
        throw new Error("Git-ignored path: " + path);
      } catch (error) {
        if ((error as { code?: unknown }).code !== 1) throw error;
      }
    }
    try {
      const stat = await lstat(absolute);
      if (!stat.isFile() || stat.size > maxFileSize) throw new Error("Expected a regular file of at most 512 KiB.");
      const bytes = await readFile(absolute);
      if (bytes.length > maxFileSize) throw new Error("File exceeds 512 KiB.");
      return { absolute, bytes, mode: stat.mode & 0o777 };
    } catch (error) {
      if (!(allowMissing && missing(error))) throw error;
      return { absolute, bytes: null, mode: 0o644 };
    }
  }

  async list(): Promise<string[]> {
    const files = (await this.git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).split("\0");
    const visible: string[] = [];
    for (const path of [...new Set(files)].sort()) {
      try {
        if ((await lstat(await this.path(path))).isFile()) visible.push(path);
      } catch {
        // Git can report deleted or protected paths.
      }
    }
    return visible;
  }

  async read(path: string, from = 1, to = from + 199): Promise<string> {
    const file = await this.file(path);
    const lines = textOf(file.bytes!).split(/\r?\n/);
    return lines.slice(from - 1, Math.min(to, from + 499)).join("\n").slice(0, 32_000);
  }

  async search(query: string): Promise<{ path: string; line: number; text: string }[]> {
    const matches: { path: string; line: number; text: string }[] = [];
    const paths = await this.list();
    for (const path of paths.slice(0, 4_000)) {
      try {
        const { bytes } = await this.file(path, false, true);
        const lines = textOf(bytes!).split(/\r?\n/);
        for (const [index, line] of lines.entries()) {
          if (line.includes(query)) matches.push({ path, line: index + 1, text: line.slice(0, 240) });
          if (matches.length === 100) return matches;
        }
      } catch {
        // Search ignores files the text reader cannot decode.
      }
    }
    return matches;
  }

  async prepareEdit(input: EditInput, record?: (edit: CheckpointEdit) => () => void) {
    const original = await this.file(input.path, true);
    const oldText = original.bytes ? textOf(original.bytes) : "";
    let newText = "";
    if ("content" in input) {
      if (original.bytes !== null) throw new Error("File already exists.");
      newText = input.content;
    } else {
      if (original.bytes === null) throw new Error("File does not exist.");
      if ("oldText" in input) {
        const normalize = (text: string) => text.replace(/\r\n/g, "\n");
        const normalized = normalize(oldText);
        const old = normalize(input.oldText);
        const first = normalized.indexOf(old);
        if (!old || first < 0 || normalized.indexOf(old, first + 1) >= 0) {
          throw new Error("The old text must match exactly once.");
        }
        newText = normalized.slice(0, first) + normalize(input.newText) + normalized.slice(first + old.length);
        if (oldText.includes("\r\n")) {
          if (/(?<!\r)\n/.test(oldText)) throw new Error("File has mixed line endings.");
          newText = newText.replaceAll("\n", "\r\n");
        }
      }
    }
    const remove = "remove" in input;
    if (newText.includes("\0") || Buffer.byteLength(newText) > maxFileSize) {
      throw new Error("Edits must produce a UTF-8 text file of at most 512 KiB.");
    }
    const before = { text: original.bytes === null ? null : oldText, mode: original.mode };
    let mode = original.mode;
    if (original.bytes === null) mode = process.platform === "win32" ? 0o666 : original.mode & ~process.umask();
    return this.prepareChange({
      path: pathParts(input.path).join("/"), before, after: { text: remove ? null : newText, mode },
    }, record);
  }

  private async state(path: string): Promise<FileState> {
    const file = await this.file(path, true);
    return { text: file.bytes === null ? null : textOf(file.bytes), mode: file.mode };
  }

  private prepareChange(edit: CheckpointEdit, record?: (edit: CheckpointEdit) => () => void) {
    const { path, before, after } = edit;
    const preview = createTwoFilesPatch(before.text === null ? "/dev/null" : path,
      after.text === null ? "/dev/null" : path, before.text ?? "", after.text ?? "");
    return {
      preview,
      apply: async () => {
        const current = await this.file(path, true);
        const actual = { text: current.bytes === null ? null : textOf(current.bytes), mode: current.mode };
        if (!sameState(before, actual)) throw new Error("The file changed while waiting for approval: " + path);
        const markApplied = record?.(edit);
        if (after.text === null) {
          await unlink(current.absolute);
        } else if (before.text === null) {
          await mkdir(dirname(current.absolute), { recursive: true });
          await this.path(path, true);
          await writeFile(current.absolute, after.text, { flag: "wx", mode: after.mode });
          if (process.platform !== "win32") await chmod(current.absolute, after.mode);
        } else {
          const temp = join(dirname(current.absolute), ".yah-" + randomUUID());
          try {
            await writeFile(temp, after.text, { flag: "wx", mode: after.mode });
            if (process.platform !== "win32") await chmod(temp, after.mode);
            await rename(temp, current.absolute);
          } finally {
            await unlink(temp).catch((error: unknown) => { if (!missing(error)) throw error; });
          }
        }
        markApplied?.();
        return { path };
      },
    };
  }

  async prepareUndo(edits: RecordedEdit[]) {
    const byPath = new Map<string, RecordedEdit[]>();
    for (const edit of edits) {
      const key = process.platform === "win32" ? edit.path.toLowerCase() : edit.path;
      const group = byPath.get(key) ?? [];
      group.push(edit);
      byPath.set(key, group);
    }

    const actions = [];
    for (const group of byPath.values()) {
      const { path, before } = group[0];
      const actual = await this.state(path);
      if (sameState(actual, before)) continue;

      let after = before;
      for (const [index, edit] of group.entries()) {
        if (!sameState(after, edit.before)) {
          throw new Error("Undo conflict: " + path + " changed between harness edits.");
        }
        const followingState = group[index + 1]?.before ?? actual;
        // An edit intent can survive a crash before its disk write or completion marker.
        if (edit.applied || !sameState(followingState, edit.before)) after = edit.after;
      }
      if (!sameState(actual, after)) throw new Error("Undo conflict: " + path + " changed after the harness edit.");
      actions.push({ path, ...this.prepareChange({ path, before: after, after: before }) });
    }
    return { actions, paths: actions.map((action) => action.path) };
  }

  private async withoutGitFilters(): Promise<string[]> {
    // File inspection and checkout should not invoke external programs from Git filter settings.
    const keys = await this.git(["config", "--null", "--name-only", "--get-regexp",
      "^filter\\..*\\.(clean|smudge|process|required)$"]).catch((error: unknown) => {
      if ((error as { code?: unknown }).code === 1) return "";
      throw error;
    });
    const filters = new Set(keys.split("\0").filter(Boolean).map((key) => key.slice(0, key.lastIndexOf("."))));
    return [...filters].flatMap((filter) => [
      "-c", filter + ".clean=", "-c", filter + ".smudge=", "-c", filter + ".process=", "-c", filter + ".required=false",
    ]);
  }

  async head(): Promise<string> {
    return (await this.git(["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  }

  async inWorktree<T>(base: string, run: (workspace: Workspace) => Promise<T>): Promise<T> {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "yah-worker-")));
    const hooks = join(scratch, "hooks");
    const target = join(scratch, "worktree");
    await mkdir(hooks);
    let registered = false;
    try {
      const safeConfig = await this.withoutGitFilters();
      await this.git([...safeConfig, "-c", "core.hooksPath=" + hooks, "-c", "submodule.recurse=false",
        "worktree", "add", "--quiet", "--detach", "--", target, base]);
      registered = true;
      return await run(await Workspace.open(target));
    } finally {
      try {
        if (registered) {
          const resolved = await realpath(target);
          if (dirname(resolved) !== scratch) throw new Error("The worker worktree moved outside its temporary directory.");
          await this.git(["-c", "core.hooksPath=" + hooks, "worktree", "remove", "--force", "--", resolved]);
        }
      } finally {
        await rmdir(hooks).catch(() => {});
        await rmdir(scratch).catch(() => {});
      }
    }
  }

  async diff(): Promise<string> {
    const safeConfig = await this.withoutGitFilters();
    const base = await this.git(["rev-parse", "--verify", "HEAD"]).then(() => true, () => false);
    const comparisons = base ? [["HEAD"]] : [["--cached"], []];
    const sections: string[] = [];
    let size = 0;
    const add = (content: string) => {
      if (size < maxDiffSize) sections.push(content.slice(0, maxDiffSize - size));
      size += content.length;
    };
    for (const comparison of comparisons) {
      const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", ...comparison];
      const paths = (await this.git([...safeConfig, ...args, "--name-only", "-z", "--"])).split("\0").filter(Boolean);
      if (!base && paths.length) add(comparison.length ? "Staged changes:\n" : "Unstaged changes:\n");
      for (const path of paths) {
        try {
          await this.path(path, true);
          add(await this.git([...safeConfig, "--literal-pathspecs", ...args, "--", path]));
        } catch {
          // Protected paths and unrenderable diffs are omitted.
        }
        if (size > maxDiffSize) return sections.join("") + "\n[diff truncated]";
      }
    }
    const untracked = (await this.git(["ls-files", "-z", "--others", "--exclude-standard"])).split("\0").filter(Boolean);
    for (const path of untracked) {
      try {
        const { bytes } = await this.file(path);
        add(createTwoFilesPatch("/dev/null", path, "", textOf(bytes!)) + "\n");
      } catch {
        // Only allowed text files can be shown.
      }
      if (size > maxDiffSize) return sections.join("") + "\n[diff truncated]";
    }
    return sections.join("") || "No visible changes.";
  }
}
