import { lstat, readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { defineTool } from "../tools/index.js";
import type { Workspace } from "../tools/workspace.js";

const frontmatter = z.object({
  name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64),
  description: z.string().trim().min(1).max(1024),
});

export async function discoverSkills(workspace: Workspace, userDir = join(homedir(), ".agents", "skills")) {
  const selected = new Map<string, { description: string; load: () => Promise<string> }>();
  async function scan(directory: string, readSkill: (name: string) => Promise<string>) {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.filter((entry) => entry.isDirectory()).slice(0, 100)) {
      try {
        const load = () => readSkill(entry.name);
        const text = await load();
        const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
        if (!header) continue;
        const { name, description } = frontmatter.parse(parse(header));
        selected.set(name, { description, load });
      } catch {
        // An incomplete or protected skill does not block normal coding tools.
      }
    }
  }
  await scan(userDir, async (name) => {
    const path = join(userDir, name, "SKILL.md");
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 32_000) throw new Error("Invalid skill file.");
    return readFile(path, "utf8");
  });
  const projectDir = await workspace.path(".agents/skills").catch(() => undefined);
  if (projectDir) {
    await scan(projectDir, (name) => workspace.read(".agents/skills/" + name + "/SKILL.md", 1, 500));
  }
  const entries = [...selected].map(([name, skill]) => ({
    name, description: skill.description.replace(/\s+/g, " ").slice(0, 250),
  }));
  const catalog = entries.map(({ name, description }) => name + ": " + description).join("\n");
  const list = entries.length ? defineTool(
    "read", "List available skills by page. Use nextOffset to continue.",
    z.object({ offset: z.number().int().min(0).optional() }),
    async ({ offset = 0 }) => ({
      preview: "List skills",
      execute: async () => {
        const skills = entries.slice(offset, offset + 12);
        const end = offset + skills.length;
        return { skills, nextOffset: end < entries.length ? end : null };
      },
    }),
  ) : undefined;
  const tool = selected.size ? defineTool(
    "read", "Load the contents of a listed skill.", z.object({ name: z.string().max(64) }),
    async ({ name }) => {
      const skill = selected.get(name);
      if (!skill) throw new Error("Unknown skill: " + name);
      return { preview: "Load skill " + name, execute: () => skill.load() };
    },
  ) : undefined;
  return { catalog, list, tool };
}
