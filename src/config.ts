import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";

const providerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.enum(["openai", "anthropic", "google"]), keyEnv: z.string().min(1).optional() }),
  z.object({ type: z.literal("openai-compatible"), baseURL: z.url({ protocol: /^https?$/ }), keyEnv: z.string().min(1).optional() }),
]);
const modelSchema = z.object({
  model: z.string().min(1),
  contextLimit: z.number().int().min(4_000),
});
const configSchema = z.object({
  defaultModel: z.string().optional(),
  subagentModel: z.string().optional(),
  providers: z.record(z.string().min(1), providerSchema).default({}),
  models: z.record(z.string().regex(/^[^/]+\/.+$/), modelSchema).default({}),
  commandSandbox: z.object({
    image: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,199}$/),
    writeWorkspace: z.boolean().default(false),
  }).optional(),
  checks: z.record(z.string().min(1), z.string().min(1)).default({}),
  mcp: z.record(z.string().min(1), z.discriminatedUnion("type", [
    z.object({ type: z.literal("stdio"), command: z.string().min(1), args: z.array(z.string()).default([]), env: z.array(z.string()).default([]) }),
    z.object({ type: z.literal("http"), url: z.url({ protocol: /^https?$/ }), tokenEnv: z.string().min(1).optional() }),
  ])).default({}),
});

export type Config = z.infer<typeof configSchema> & { home: string };
export const defaultKeys = {
  openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY", google: "GOOGLE_GENERATIVE_AI_API_KEY",
};

export async function loadConfig(env: NodeJS.ProcessEnv): Promise<Config> {
  const parent = process.platform === "win32" ? env.LOCALAPPDATA : env.XDG_CONFIG_HOME;
  const home = resolve(env.YAH_HOME ?? join(parent || join(homedir(), ".config"), "yah"));
  await mkdir(home, { recursive: true });
  let input: unknown = {};
  try {
    input = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const config = configSchema.parse(input);
  const providers: Config["providers"] = {
    openai: { type: "openai" }, anthropic: { type: "anthropic" }, google: { type: "google" }, ...config.providers,
  };
  for (const model of Object.keys(config.models)) {
    const provider = model.split("/")[0];
    if (!Object.hasOwn(providers, provider) || provider === "scripted") {
      throw new Error("Invalid provider for model profile: " + model);
    }
  }
  if (config.defaultModel && !Object.hasOwn(config.models, config.defaultModel)) {
    throw new Error("Default model profile is not configured: " + config.defaultModel);
  }
  if (config.subagentModel && !Object.hasOwn(config.models, config.subagentModel)) {
    throw new Error("Sub-agent model profile is not configured: " + config.subagentModel);
  }
  return { ...config, home, providers };
}

export function credentialNames(config: Config): string[] {
  return [
    ...Object.values(defaultKeys),
    ...Object.values(config.providers).flatMap((provider) => provider.keyEnv ? [provider.keyEnv] : []),
    ...Object.values(config.mcp).flatMap((server) => server.type === "http" && server.tokenEnv ? [server.tokenEnv] : []),
  ];
}
