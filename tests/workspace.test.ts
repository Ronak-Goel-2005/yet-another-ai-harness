import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, test } from "vitest";
import { Workspace } from "../src/tools/workspace.js";

let root: string;
let workspace: Workspace;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "yah-workspace-"));
  execFileSync("git", ["init", "--quiet", root]);
  await writeFile(join(root, "app.txt"), "first\r\nsecond\r\n");
  await writeFile(join(root, ".env"), "API_KEY=secret");
  await writeFile(join(root, ".gitignore"), "ignored.txt\n");
  await writeFile(join(root, "ignored.txt"), "not workspace input");
  workspace = await Workspace.open(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("discovers and searches files while excluding credentials and ignored files", async () => {
  expect(await workspace.list()).toEqual([".gitignore", "app.txt"]);
  expect(await workspace.search("second")).toEqual([{ path: "app.txt", line: 2, text: "second" }]);
  await expect(workspace.read(".env")).rejects.toThrow();
  await expect(workspace.read("../outside")).rejects.toThrow();
  await expect(workspace.read("ignored.txt")).rejects.toThrow();
});

test("rejects linked directories and alternate data streams", async () => {
  const other = await mkdtemp(join(tmpdir(), "yah-outside-"));
  try {
    await writeFile(join(other, "file.txt"), "outside");
    await symlink(other, join(root, "redirect"), process.platform === "win32" ? "junction" : "dir");
    await expect(workspace.read("redirect/file.txt")).rejects.toThrow();
    await expect(workspace.prepareEdit({ path: "app.txt:stream", content: "outside" })).rejects.toThrow();
  } finally {
    await rm(other, { recursive: true, force: true });
  }
});

test("previews a single edit, validates the original bytes, and preserves CRLF", async () => {
  const edit = await workspace.prepareEdit({ path: "app.txt", oldText: "second\n", newText: "updated\n" });
  expect(edit.preview).toContain("+updated");
  expect(await readFile(join(root, "app.txt"), "utf8")).toContain("second");
  await edit.apply();
  expect(await readFile(join(root, "app.txt"), "utf8")).toBe("first\r\nupdated\r\n");
  const stale = await workspace.prepareEdit({ path: "app.txt", oldText: "first", newText: "new" });
  await writeFile(join(root, "app.txt"), "manual changes\n");
  await expect(stale.apply()).rejects.toThrow(/changed/i);
});

test("can create a nested file, show it in the diff, and remove it", async () => {
  const edit = await workspace.prepareEdit({ path: "src/code.txt", content: "hello\n" });
  await edit.apply();
  expect(await workspace.diff()).toContain("+hello");
  const removal = await workspace.prepareEdit({ path: "src/code.txt", remove: true });
  await removal.apply();
  expect(await workspace.list()).not.toContain("src/code.txt");
  await mkdir(join(root, "empty"));
});
