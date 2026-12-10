import { Session } from "@zaly/agent/session"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "pathe"
import { afterEach, describe, expect, test, vi } from "vitest"
import { CliContext } from "../src/core/ctx.ts"
import { buildResumeHint, formatResumeHint, shellQuote } from "../src/core/resume-hint.ts"

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).toReversed()) await fn()
  vi.restoreAllMocks()
})

describe("resume-hint", () => {
  test("quotes shell tokens only when necessary", () => {
    expect(shellQuote("abc-123_456")).toBe("abc-123_456")
    expect(shellQuote("my-acp --stdio")).toBe("'my-acp --stdio'")
    expect(shellQuote("it's ok")).toBe(String.raw`'it'\''s ok'`)
  })

  test("builds minimal zaly --session command for default ACP agent and includes --agent when different", () => {
    expect(
      buildResumeHint({
        acp: {
          agent: { command: ["agy", "acp", "--stdio"], id: "agy", label: "agy" },
          sessionId: "3d0695a8-1c78-4677-8214-3075bbe65602",
          sessionTitle: "Branch Chat",
          supportsLoadSession: true,
        },
        configuredAgent: "agy",
      })
    ).toEqual({
      command: "zaly --session 3d0695a8-1c78-4677-8214-3075bbe65602",
      title: "Branch Chat",
    })

    expect(
      buildResumeHint({
        acp: {
          agent: { command: ["node", "claude-acp.js"], id: "claude", label: "claude" },
          sessionId: "claude-sess-99",
          sessionTitle: undefined,
          supportsLoadSession: true,
        },
        configuredAgent: "agy",
      })
    ).toEqual({
      command: "zaly --agent claude --session claude-sess-99",
    })
  })

  test("preserves --agent-cmd for custom ACP agents unless live-switched to another agent", () => {
    expect(
      buildResumeHint({
        acp: {
          agent: { command: ["my-acp", "--stdio"], id: "my-acp", label: "my-acp" },
          sessionId: "custom-1",
          sessionTitle: undefined,
          supportsLoadSession: true,
        },
        configuredAgent: "agy",
        flags: { agentCmd: "my-acp --stdio" },
      })
    ).toEqual({
      command: "zaly --agent-cmd 'my-acp --stdio' --session custom-1",
    })

    // Live-switched from custom --agent-cmd to built-in claude
    expect(
      buildResumeHint({
        acp: {
          agent: { command: ["node", "claude.js"], id: "claude", label: "claude" },
          sessionId: "claude-2",
          sessionTitle: undefined,
          supportsLoadSession: true,
        },
        configuredAgent: "agy",
        flags: { agentCmd: "my-acp --stdio" },
      })
    ).toEqual({
      command: "zaly --agent claude --session claude-2",
    })
  })

  test("omits ACP resume hint when loadSession is unsupported or sessionId is empty", () => {
    expect(
      buildResumeHint({
        acp: {
          agent: { command: ["dummy"], id: "dummy", label: "dummy" },
          sessionId: "sess-1",
          sessionTitle: undefined,
          supportsLoadSession: false,
        },
      })
    ).toBeUndefined()

    expect(
      buildResumeHint({
        acp: {
          agent: { command: ["agy", "acp", "--stdio"], id: "agy", label: "agy" },
          sessionId: "",
          sessionTitle: undefined,
          supportsLoadSession: true,
        },
      })
    ).toBeUndefined()
  })

  test("builds resume command for persisted local sessions and adds --local when default agent is ACP", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zaly-resume-hint-"))
    cleanups.push(() => rmSync(dir, { force: true, recursive: true }))
    const sessionPath = join(dir, "session.jsonl")
    const session = await Session.load({ path: sessionPath })
    cleanups.push(() => session.close())

    // Unstarted empty session without file on disk returns undefined
    expect(
      buildResumeHint({
        agent: { session },
        configuredAgent: undefined,
      })
    ).toBeUndefined()

    await session.add({ content: "hello", role: "user" })

    expect(
      buildResumeHint({
        agent: { session },
        configuredAgent: undefined,
      })
    ).toEqual({
      command: `zaly --session ${session.id}`,
    })

    expect(
      buildResumeHint({
        agent: { session },
        configuredAgent: "agy",
      })
    ).toEqual({
      command: `zaly --local --session ${session.id}`,
    })

    // Ephemeral in-memory session cannot be resumed
    const memSession = await Session.load()
    cleanups.push(() => memSession.close())
    await memSession.add({ content: "temp", role: "user" })
    expect(buildResumeHint({ agent: { session: memSession } })).toBeUndefined()
  })

  test("formats resume hint with standalone copyable command line", () => {
    expect(formatResumeHint({ command: "zaly --session abc" })).toBe(
      "\nResume this session with:\nzaly --session abc\n"
    )
    expect(formatResumeHint({ command: "zaly --session abc", title: "Fix bug" })).toBe(
      "\nResume this session (Fix bug) with:\nzaly --session abc\n"
    )
  })

  test("CliContext.onAfterCleanup runs after resource disposal and flush", async () => {
    const ctx = new CliContext()
    const order: string[] = []
    ctx.acp = {
      dispose: async () => {
        order.push("acp.dispose")
      },
    } as unknown as NonNullable<CliContext["acp"]>
    vi.spyOn(ctx, "flush").mockImplementation(async () => {
      order.push("ctx.flush")
    })
    ctx.onAfterCleanup(() => {
      order.push("afterCleanup")
    })

    await ctx.cleanup()
    expect(order).toEqual(["acp.dispose", "ctx.flush", "afterCleanup"])
  })
})
