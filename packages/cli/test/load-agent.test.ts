import type { State } from "@zaly/config"

import { loadSession } from "@zaly/agent/session"
import { JsonFile } from "@zaly/shared/json"
import { zalyPaths } from "@zaly/shared/paths"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "pathe"
import { expect, test, vi } from "vitest"
import { mockModel } from "../../agent/test/helpers.ts"
import { loadAgent } from "../src/core/agent.ts"
import { CliContext } from "../src/core/ctx.ts"

async function withContext(run: (ctx: CliContext) => Promise<void>) {
  const ctx = new CliContext({ skills: false })
  try {
    await ctx.loadConfig()
    for (const scope of ["user", "project"] as const)
      Object.defineProperty(ctx.config[scope], "$", { value: { ...ctx.config[scope].$, mcp: {} } })
    await run(ctx)
  } finally {
    await ctx.cleanup()
  }
}

test("saving the last model preserves input history across state reloads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zaly-history-state-"))
  try {
    await withContext(async (ctx) => {
      const model = mockModel([])
      await loadAgent(ctx, { model, session: {} })
      const state = new JsonFile<State, State>(join(dir, "state.json"), { default: {} })
      const history = ["first prompt", "second prompt"]
      await state.update({ inputHistory: history, lastModel: "old/model" })
      Object.defineProperty(ctx.config, "state", { configurable: true, value: state })
      Object.defineProperty(ctx, "headless", { configurable: true, value: false })
      try {
        const models = await ctx.models()
        vi.spyOn(models, "load").mockResolvedValue(model)
        await ctx.loadModel("mock/x", { reload: true })
        expect(state.$).toEqual({ inputHistory: history, lastModel: model.id })
        const reopened = new JsonFile<State, State>(state.path, { default: {} })
        await reopened.refresh()
        expect(reopened.$).toEqual({ inputHistory: history, lastModel: model.id })
      } finally {
        Reflect.deleteProperty(ctx.config, "state")
        Reflect.deleteProperty(ctx, "headless")
      }
    })
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})

test("loadAgent defers tools and prompt rendering until requested", async () => {
  await withContext(async (ctx) => {
    const tools = await ctx.tools()
    const load = vi.spyOn(tools, "load").mockResolvedValue([])
    const prompts = await ctx.prompts()
    const render = vi.spyOn(prompts, "render").mockResolvedValue([{ name: "test", text: "ready" }])
    const { agent } = await loadAgent(ctx, { model: mockModel([]), session: {} })
    expect(load).not.toHaveBeenCalled()
    expect(render).not.toHaveBeenCalled()
    expect(await agent.tools()).toEqual([])
    expect(await agent.prompt()).toEqual(["ready"])
    expect(load).toHaveBeenCalledOnce()
    expect(render).toHaveBeenCalledOnce()
  })
})

test("plugin-only MCP servers are available to the agent until unregistered", async () => {
  await withContext(async (ctx) => {
    const mcp = vi.spyOn(ctx, "mcp")
    const unregister = ctx.plugins.registerMcpServer({
      config: {
        args: [
          "-e",
          `require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
          const { id, method } = JSON.parse(line);
          if (id === undefined) return;
          const response = method === 'server/discover' ? { error: { code: -32601, message: 'Method not found' } }
            : { result: method === 'initialize'
              ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
              : method === 'tools/call' ? { content: [], structuredContent: { echo: 'ok' } }
              : { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] } };
          console.log(JSON.stringify({ jsonrpc: '2.0', id, ...response }));
        });`,
        ],
        command: process.execPath,
        type: "stdio",
      },
      id: "fixture",
      scope: "user",
      source: "plugin:test",
    })
    ctx.config.user.$.resources = { ".": { mcp: { servers: ["fixture"], tools: ["fixture.*"] } } }
    const model = mockModel([
      [
        {
          id: "run-mcp",
          name: "mcp_run",
          params: { code: "console.log((await fixture.echo({})).result.echo)" },
          type: "tool-call",
        },
        { finishReason: "tool-calls", type: "finish", usage: { input: 1, output: 1 } },
      ],
      [
        { delta: "done", type: "text-delta" },
        { finishReason: "stop", type: "finish", usage: { input: 1, output: 1 } },
      ],
    ])
    const { agent } = await loadAgent(ctx, { model, permissions: { preset: "yolo" }, session: {} })
    expect(mcp).not.toHaveBeenCalled()
    const manager = await ctx.mcp()
    await manager.waitReady()
    const context = async () => {
      const request = {
        messages: [],
        prompt: await agent.prompt(),
        signal: ctx.signal,
        tools: await agent.tools(),
      }
      await agent.emitSerial("context", request)
      return request
    }
    const before = await context()
    expect(before.tools.map(({ name }) => name)).toContain("mcp_run")
    expect(before.prompt.join("\n")).toContain("- Functions: echo")
    const taskTools = await agent.tasks.tools()
    expect(taskTools.map(({ name }) => name)).toContain("mcp_run")
    agent.send({ content: "use the fixture", role: "user" }, { run: false })
    await agent.run()
    const results = agent.messages.filter((message) => message.role === "tool")
    expect(results).toHaveLength(1)
    expect(results[0].content).toMatchObject([
      { name: "mcp_run", isError: false, content: [{ type: "text", text: "ok" }] },
    ])

    unregister()
    await manager.waitReady()
    expect(manager.clients()).toEqual([])
    const after = await context()
    expect(after.tools.map(({ name }) => name)).not.toContain("mcp_run")
    expect(after.prompt.join("\n")).not.toContain("- Functions: echo")
  })
})

test("prompt reads use current resources without caching a superseded render", async () => {
  await withContext(async (ctx) => {
    const prompts = await ctx.prompts()
    const started = Promise.withResolvers<void>()
    const stale = Promise.withResolvers<{ name: string; text: string }[]>()
    vi.spyOn(prompts, "render")
      .mockImplementationOnce(() => {
        started.resolve()
        return stale.promise
      })
      .mockResolvedValue([{ name: "test", text: "latest" }])
    const { agent } = await loadAgent(ctx, { model: mockModel([]), session: {} })
    const first = agent.prompt()
    await started.promise
    prompts.register({ name: "test", text: "latest" })
    expect(await agent.prompt()).toEqual(["latest"])
    stale.resolve([{ name: "test", text: "stale" }])
    expect(await first).toEqual(["stale"])
    expect(await agent.prompt()).toEqual(["latest"])
  })
})

test("tools loader failures propagate on demand rather than during loadAgent", async () => {
  await withContext(async (ctx) => {
    const tools = await ctx.tools()
    vi.spyOn(tools, "load").mockImplementation(() => {
      throw new Error("tools failed")
    })
    const { agent } = await loadAgent(ctx, { model: mockModel([]), session: {} })
    await expect(agent.tools()).rejects.toThrow("tools failed")
  })
})

test("explicit tools and prompt providers override the CLI defaults", async () => {
  await withContext(async (ctx) => {
    const tools = await ctx.tools()
    const load = vi.spyOn(tools, "load")
    const customTools = vi.fn(async () => [])
    const { agent } = await loadAgent(ctx, {
      model: mockModel([]),
      prompt: async () => ["custom"],
      session: {},
      tools: customTools,
    })
    expect(await agent.tools()).toEqual([])
    expect(await agent.prompt()).toEqual(["custom"])
    expect(customTools).toHaveBeenCalledOnce()
    expect(load).not.toHaveBeenCalled()
  })
})

test("releasing local mode detaches model listeners and starts a fresh session on return", async () => {
  await withContext(async (ctx) => {
    ctx.flags = { ...ctx.flags, agent: "claude" }
    const first = mockModel([])
    const { agent } = await loadAgent(ctx, { model: first, session: {} })
    expect(ctx.isAcp).toBe(false)
    const previous = agent.session
    const models = await ctx.models()
    await ctx.releaseLocalAgent()
    expect(ctx.$agent).toBeUndefined()
    const second = mockModel([])
    models.active = second
    expect(agent.model).toBe(first)
    const { agent: next } = await loadAgent(ctx, { model: second, session: {} })
    expect(next.session).not.toBe(previous)
    expect(next.model).toBe(second)
  })
})

test("switching from an external session saves a new local conversation that can be reopened", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zaly-local-switch-"))
  const original = Object.getOwnPropertyDescriptor(zalyPaths, "sessions")!
  Object.defineProperty(zalyPaths, "sessions", { configurable: true, get: () => dir })
  try {
    await withContext(async (ctx) => {
      ctx.flags = { agent: "agy", session: "external-session" }
      const session = await ctx.startLocalSession()
      const { agent } = await loadAgent(ctx, { model: mockModel([]) })
      expect(agent.session).toBe(session)
      expect(session.path).toContain(dir)
      await session.add({ content: "saved after switch", role: "user", ts: Date.now() })
      await ctx.releaseLocalAgent()
      const reopened = await loadSession({ path: session.path })
      try {
        expect(reopened.messages[0]?.content).toBe("saved after switch")
      } finally {
        await reopened.close()
      }
    })
  } finally {
    Object.defineProperty(zalyPaths, "sessions", original)
    rmSync(dir, { force: true, recursive: true })
  }
})

test.each([
  { agent: "agy", expectedModel: "mock/local", expectedReasoning: "medium" },
  { agent: "local", expectedModel: "mock/explicit", expectedReasoning: "xhigh" },
])(
  "only apply model and reasoning flags to the launch backend ($agent)",
  async ({ agent, expectedModel, expectedReasoning }) => {
    const model = agent === "agy" ? "gemini-4-neon" : "mock/explicit"
    const ctx = new CliContext({ agent, model, reasoning: "xhigh" })
    try {
      const config = await ctx.loadConfig()
      Object.defineProperty(ctx, "headless", { value: true })
      Object.defineProperty(config.project, "$", {
        value: { ...config.project.$, model: "mock/local", reasoning: "medium" },
      })
      const models = await ctx.models()
      const load = vi.spyOn(models, "load").mockRejectedValue(new Error("offline"))
      const result = await loadAgent(ctx, { session: {} })
      expect(load).toHaveBeenCalledWith(expectedModel)
      expect(result.agent.ctx.reasoning).toBe(expectedReasoning)
      expect(ctx.flags.model).toBe(model)
      expect(ctx.flags.reasoning).toBe("xhigh")
    } finally {
      await ctx.cleanup()
    }
  }
)
test("MCP registrations derive scope from plugin ownership, with explicit-plugin fallback", async () => {
  await withContext(async (ctx) => {
    const owner = vi.spyOn(ctx.config.resources, "owner")
    owner.mockReturnValueOnce({ scope: "project" } as never)
    owner.mockReturnValueOnce({ scope: "user" } as never)
    owner.mockReturnValueOnce(undefined)
    const paths = ["/pack/project/plugins/entry.ts", "/pack/user/plugins/entry.ts", "/extra.ts"]
    const unregister = paths.map((plugin, index) =>
      ctx.plugins.registerMcpServer({
        config: { type: "http", url: "https://example.com/mcp" },
        id: `fixture${index}`,
        plugin,
        source: "fixture",
      })
    )
    expect(ctx.plugins.mcpServers.map(({ scope }) => scope)).toEqual(["project", "user", "user"])
    paths.forEach((path) => expect(owner).toHaveBeenCalledWith(path))
    unregister.forEach((fn) => fn())
    owner.mockRestore()
  })
})
