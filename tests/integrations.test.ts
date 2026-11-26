import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { expect, test } from "vitest";
import { z } from "zod";
import { loadConfig } from "../src/config.js";
import { McpConnections } from "../src/integrations/mcp.js";
import { discoverSkills } from "../src/integrations/skills.js";
import { liveProvider } from "../src/providers/live.js";
import { Workspace } from "../src/tools/workspace.js";

test("discovers skill metadata and loads the body on request", async () => {
  const root = await mkdtemp(join(tmpdir(), "yah-skill-"));
  try {
    execFileSync("git", ["init", "--quiet", root]);
    const path = join(root, ".agents", "skills", "review");
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "SKILL.md"), "---\nname: review\ndescription: Review a patch\n---\nLook for regressions.\n");
    const skills = await discoverSkills(await Workspace.open(root), join(root, "no-user-skills"));
    expect(skills.catalog).toContain("review: Review a patch");
    expect(skills.catalog).not.toContain("Look for regressions.");
    const action = await skills.tool!.prepare({ name: "review" }, new AbortController().signal);
    expect(await action.execute(new AbortController().signal)).toContain("Look for regressions.");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validates MCP arguments and makes a stdio tool request", async () => {
  const fixture = fileURLToPath(new URL("./fixtures/mcp-echo.mjs", import.meta.url));
  const connections = new McpConnections({ local: { type: "stdio", command: process.execPath, args: [fixture], env: [] } }, process.env);
  const signal = new AbortController().signal;
  try {
    const tools = await connections.tools(signal);
    expect(connections.status()).toContain("local: connected");
    const echo = Object.values(tools)[0];
    await expect(echo.prepare({ text: 123 }, signal)).rejects.toThrow();
    const action = await echo.prepare({ text: "hello" }, signal);
    expect(action.preview).toContain("hello");
    expect(await action.execute(signal)).toMatchObject({ content: [{ type: "text", text: "hello" }] });
  } finally {
    await connections.close();
  }
});

test("calls a Streamable HTTP tool with the configured bearer token", async () => {
  const requestAuth: string[] = [];
  const server = createServer(async (request, response) => {
    requestAuth.push(request.headers.authorization ?? "");
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const mcp = new McpServer({ name: "http-echo", version: "1.0.0" });
    mcp.registerTool("echo", { inputSchema: { text: z.string() } }, ({ text }) => ({ content: [{ type: "text", text }] }));
    response.once("close", () => { void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const connections = new McpConnections({ remote: { type: "http", url: "http://127.0.0.1:" + address.port, tokenEnv: "MCP_TEST_KEY" } },
    { MCP_TEST_KEY: "fake-key" });
  const signal = new AbortController().signal;
  try {
    const tools = await connections.tools(signal);
    const echo = Object.values(tools)[0];
    const action = await echo.prepare({ text: "remote" }, signal);
    expect(await action.execute(signal)).toMatchObject({ content: [{ type: "text", text: "remote" }] });
    expect(requestAuth.every((value) => value === "Bearer fake-key")).toBe(true);
  } finally {
    await connections.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("streams a configured compatible provider tool call and sends the result back", async () => {
  const received: { authorization?: string; body: string }[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    received.push({ authorization: request.headers.authorization, body });
    response.setHeader("content-type", "text/event-stream");
    const delta = received.length === 1 ? {
      role: "assistant", tool_calls: [{ index: 0, id: "tool-1", type: "function", function: { name: "inspect", arguments: "{}" } }],
    } : { content: "Finished" };
    response.end("data: " + JSON.stringify({
      id: "stream-test", object: "chat.completion.chunk", model: "test", created: 1,
      choices: [{ index: 0, delta, finish_reason: received.length === 1 ? "tool_calls" : "stop" }],
    }) + "\n\ndata: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const home = await mkdtemp(join(tmpdir(), "yah-transport-"));
  try {
    await writeFile(join(home, "config.json"), JSON.stringify({
      providers: { local: { type: "openai-compatible", baseURL: "http://127.0.0.1:" + address.port, keyEnv: "COMPAT_KEY" } },
      models: { "local/test": { model: "test", contextLimit: 8000 } },
    }));
    const provider = liveProvider(await loadConfig({ YAH_HOME: home }), "local/test", { COMPAT_KEY: "mock", OPENAI_API_KEY: "other" });
    const options = { system: "workspace rules", tools: { inspect: { schema: { type: "object" }, description: "Inspect" } }, signal: new AbortController().signal };
    const step = await provider.step({ ...options, messages: [{ role: "user", text: "Read" }] });
    expect(step.calls).toEqual([{ id: "tool-1", name: "inspect", input: {} }]);
    const response = await provider.step({ ...options, messages: [
      { role: "user", text: "Read" }, { role: "assistant", ...step },
      { role: "tool", id: "tool-1", name: "inspect", result: { ok: true, value: "remember this" } },
    ] });
    expect(response.text).toBe("Finished");
    expect(received[1].body).toContain("remember this");
    expect(received[1].authorization).toBe("Bearer mock");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});
