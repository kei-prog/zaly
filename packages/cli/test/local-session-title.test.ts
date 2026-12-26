import type { Agent } from "@zaly/agent"
import type { AppState } from "../src/types.ts"

import { Session } from "@zaly/agent/session"
import { Emitter } from "@zaly/shared"
import { createStore } from "@zaly/tui"
import { describe, expect, test } from "vitest"
import {
  attachLocalSessionTitle,
  deriveFallbackSessionTitle,
  extractUserMessageText,
  generateLocalSessionTitle,
  isLocalSessionTitleEnabled,
  LOCAL_SESSION_TITLE_STATE_KIND,
  normalizeLocalSessionTitle,
  readSessionTitle,
} from "../src/app/local-session-title.ts"
import { attachProgramStatus } from "../src/app/program-status.ts"

function makeState(overrides: Partial<AppState> = {}) {
  return createStore<AppState>({
    busy: false,
    cwd: "/tmp/project",
    footer: { left: [], right: [] },
    header: [],
    scroll: { below: 0, offset: 0, total: 0 },
    startup: { ready: {} },
    status: "ready",
    view: "preview",
    views: { preview: { mode: "preview" } },
    working: false,
    ...overrides,
  })
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  expect(predicate()).toBe(true)
}

function makeFakeAgent(initialSession: Session, model?: Agent["model"]) {
  const ctx = new Emitter<{ session: { session: Session } }>()
  let currentSession = initialSession
  const agent = {
    ctx,
    get model() {
      return model
    },
    get session() {
      return currentSession
    },
  } as unknown as Agent

  return {
    agent,
    switchSession(next: Session) {
      currentSession = next
      void ctx.emit("session", { session: next })
    },
  }
}

describe("local-session-title helpers", () => {
  test("normalizes generated titles by removing prefixes, quotes, markdown, and trailing punctuation", () => {
    expect(normalizeLocalSessionTitle('Title: "Fix Rex tab naming."')).toBe("Fix Rex tab naming")
    expect(normalizeLocalSessionTitle("タイトル：「Mac側スレッド名修正。」\n説明文")).toBe(
      "Mac側スレッド名修正"
    )
    expect(normalizeLocalSessionTitle("# **Local Zaly Title**!")).toBe("Local Zaly Title")
    expect(normalizeLocalSessionTitle("   ")).toBeUndefined()
  })

  test("derives readable fallback titles while skipping code fences", () => {
    const prompt = "```ts\nconst x = 1\n```\nMac側のスレッド名生成を直して。"
    expect(deriveFallbackSessionTitle(prompt)).toBe("Mac側のスレッド名生成を直して")
    expect(deriveFallbackSessionTitle("   ")).toBeUndefined()
  })

  test("extracts visible user message text only", () => {
    expect(extractUserMessageText({ content: "hello", role: "user" })).toBe("hello")
    expect(
      extractUserMessageText({
        content: [
          { text: "part1", type: "text" },
          { text: "part2", type: "text" },
        ],
        role: "user",
      })
    ).toBe("part1\npart2")
    expect(
      extractUserMessageText({ content: "hidden", meta: { visible: false }, role: "user" })
    ).toBeUndefined()
    expect(extractUserMessageText({ content: "reply", role: "assistant" })).toBeUndefined()
  })

  test("respects ZALY_LOCAL_TITLE opt-out values", () => {
    expect(isLocalSessionTitleEnabled({})).toBe(true)
    expect(isLocalSessionTitleEnabled({ ZALY_LOCAL_TITLE: "1" })).toBe(true)
    expect(isLocalSessionTitleEnabled({ ZALY_LOCAL_TITLE: "off" })).toBe(false)
    expect(isLocalSessionTitleEnabled({ ZALY_LOCAL_TITLE: "false" })).toBe(false)
    expect(isLocalSessionTitleEnabled({ ZALY_LOCAL_TITLE: "0" })).toBe(false)
  })

  test("generateLocalSessionTitle invokes model.stream with low-overhead options", async () => {
    const calls: { ctx: unknown; opts: unknown }[] = []
    const model = {
      stream: async (ctx: unknown, opts: unknown) => {
        calls.push({ ctx, opts })
        return {
          content: [{ text: "「Rexタブ自動命名」", type: "text" }],
          role: "assistant",
        }
      },
    } as unknown as NonNullable<Agent["model"]>

    const ac = new AbortController()
    const title = await generateLocalSessionTitle({
      model,
      prompt: "rex-runeのスレッド名生成が動いていないので直したい",
      signal: ac.signal,
    })

    expect(title).toBe("Rexタブ自動命名")
    expect(calls).toHaveLength(1)
    expect(calls[0]!.opts).toMatchObject({
      caching: false,
      maxTokens: 256,
      reasoning: "off",
      signal: ac.signal,
    })
  })
})

describe("attachLocalSessionTitle", () => {
  test("generates, persists, and syncs title to OSC 2 and rex-rune Shell tab on first user message", async () => {
    const session = await Session.load()
    const fakeModel = {} as NonNullable<Agent["model"]>
    const { agent } = makeFakeAgent(session, fakeModel)
    const state = makeState()
    const writes: string[] = []
    let currentLabel = "Shell"

    const statusHandle = attachProgramStatus({
      env: { REX_BLOCK: "block:local-test" },
      getBlocked: () => undefined,
      rexRunner: async (args) => {
        if (args[1] === "inspect") return JSON.stringify({ label: currentLabel })
        if (args[1] === "rename") {
          currentLabel = args[2] ?? currentLabel
          return ""
        }
        return undefined
      },
      state,
      writer: { write: (s) => writes.push(s) },
    })

    let generateCalls = 0
    const titleHandle = attachLocalSessionTitle({
      agent,
      env: {},
      generateTitle: async ({ prompt }) => {
        generateCalls++
        expect(prompt).toContain("スレッド名生成")
        return "Rexスレッド名自動生成"
      },
      state,
    })

    await session.add({ content: "スレッド名生成が動いていないので直して", role: "user" })
    await waitUntil(() => state.sessionTitle === "Rexスレッド名自動生成")
    await waitUntil(() => readSessionTitle(session) === "Rexスレッド名自動生成")
    await waitUntil(() => currentLabel === "Rexスレッド名自動生成")

    expect(writes).toContain("\x1b]2;Rexスレッド名自動生成\x1b\\")

    // Subsequent user messages must not re-run generation.
    await session.add({ content: "追加の質問です", role: "user" })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(generateCalls).toBe(1)

    titleHandle.dispose()
    statusHandle.dispose()
  })

  test("falls back to prompt text when LLM title generation throws or returns empty", async () => {
    const session = await Session.load()
    const fakeModel = {} as NonNullable<Agent["model"]>
    const { agent } = makeFakeAgent(session, fakeModel)
    const state = makeState()

    const handle = attachLocalSessionTitle({
      agent,
      env: {},
      generateTitle: async () => {
        throw new Error("network error")
      },
      state,
    })

    await session.add({ content: "ローカルZalyのタブ名を直したい。", role: "user" })
    await waitUntil(() => state.sessionTitle === "ローカルZalyのタブ名を直したい")
    await waitUntil(() => readSessionTitle(session) === "ローカルZalyのタブ名を直したい")

    handle.dispose()
  })

  test("restores persisted title immediately on resumed sessions without calling LLM", async () => {
    const session = await Session.load()
    await session.add({ content: "最初の依頼", role: "user" })
    await session.setState(LOCAL_SESSION_TITLE_STATE_KIND, { title: "保存済みスレッド名" })

    const fakeModel = {} as NonNullable<Agent["model"]>
    const { agent } = makeFakeAgent(session, fakeModel)
    const state = makeState()
    let calls = 0

    const handle = attachLocalSessionTitle({
      agent,
      env: {},
      generateTitle: async () => {
        calls++
        return "Should Not Run"
      },
      state,
    })

    expect(state.sessionTitle).toBe("保存済みスレッド名")
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toBe(0)

    handle.dispose()
  })

  test("backfills title when resuming an existing local session without saved title state", async () => {
    const session = await Session.load()
    await session.add({ content: "addness-fe の SSR 化を調査したい", role: "user" })

    const fakeModel = {} as NonNullable<Agent["model"]>
    const { agent } = makeFakeAgent(session, fakeModel)
    const state = makeState()

    const handle = attachLocalSessionTitle({
      agent,
      env: {},
      generateTitle: async () => "addness-fe SSR 化調査",
      state,
    })

    await waitUntil(() => state.sessionTitle === "addness-fe SSR 化調査")
    await waitUntil(() => readSessionTitle(session) === "addness-fe SSR 化調査")

    handle.dispose()
  })

  test("aborts in-flight generation and ignores stale result when switching sessions", async () => {
    const sessionA = await Session.load()
    const sessionB = await Session.load()
    await sessionB.add({ content: "別の話題", role: "user" })
    await sessionB.setState(LOCAL_SESSION_TITLE_STATE_KIND, { title: "セッションBのタイトル" })

    const fakeModel = {} as NonNullable<Agent["model"]>
    const harness = makeFakeAgent(sessionA, fakeModel)
    const state = makeState()

    let aborted = false
    let resolvePending: ((v: string | undefined) => void) | undefined
    const handle = attachLocalSessionTitle({
      agent: harness.agent,
      env: {},
      generateTitle: ({ signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            aborted = true
          })
          resolvePending = resolve
        }),
      state,
    })

    await sessionA.add({ content: "セッションAの最初の質問", role: "user" })
    await waitUntil(() => resolvePending !== undefined)

    harness.switchSession(sessionB)
    expect(aborted).toBe(true)
    expect(state.sessionTitle).toBe("セッションBのタイトル")

    // Even if the old promise resolves late, it must not clobber session B or persist to A.
    resolvePending?.("遅れて届いたAのタイトル")
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(state.sessionTitle).toBe("セッションBのタイトル")
    expect(readSessionTitle(sessionA)).toBeUndefined()

    handle.dispose()
  })

  test("regenerates title after checking out an untitled branch on the same session", async () => {
    const session = await Session.load()
    const fakeModel = {} as NonNullable<Agent["model"]>
    const harness = makeFakeAgent(session, fakeModel)
    const state = makeState()
    let calls = 0

    const handle = attachLocalSessionTitle({
      agent: harness.agent,
      env: {},
      generateTitle: async () => {
        calls++
        return calls === 1 ? "最初のブランチタイトル" : "分岐後ブランチタイトル"
      },
      state,
    })

    const firstMsgId = await session.add({ content: "ブランチ検証の最初の質問", role: "user" })
    await waitUntil(() => state.sessionTitle === "最初のブランチタイトル")
    await waitUntil(() => readSessionTitle(session) === "最初のブランチタイトル")
    expect(calls).toBe(1)

    // Simulate `/tree` checkout back to the user message before the title state node.
    await session.checkout(firstMsgId)
    harness.switchSession(session)

    await waitUntil(() => state.sessionTitle === "分岐後ブランチタイトル")
    await waitUntil(() => readSessionTitle(session) === "分岐後ブランチタイトル")
    expect(calls).toBe(2)

    handle.dispose()
  })

  test("aborts and falls back when title generation exceeds timeoutMs", async () => {
    const session = await Session.load()
    const fakeModel = {} as NonNullable<Agent["model"]>
    const { agent } = makeFakeAgent(session, fakeModel)
    const state = makeState()

    let aborted = false
    const handle = attachLocalSessionTitle({
      agent,
      env: {},
      generateTitle: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true
            reject(new Error("aborted"))
          })
        }),
      state,
      timeoutMs: 30,
    })

    await session.add({ content: "タイムアウト検証プロンプト", role: "user" })
    await waitUntil(() => aborted && state.sessionTitle === "タイムアウト検証プロンプト")

    handle.dispose()
  })

  test("skips title generation when skip=true or ZALY_LOCAL_TITLE=off", async () => {
    const session = await Session.load()
    const fakeModel = {} as NonNullable<Agent["model"]>
    const { agent } = makeFakeAgent(session, fakeModel)
    const state = makeState()
    let calls = 0

    const h1 = attachLocalSessionTitle({
      agent,
      env: { ZALY_LOCAL_TITLE: "off" },
      generateTitle: async () => {
        calls++
        return "Nope"
      },
      state,
    })
    const h2 = attachLocalSessionTitle({
      agent,
      env: {},
      generateTitle: async () => {
        calls++
        return "Nope"
      },
      skip: true,
      state,
    })

    await session.add({ content: "無視されるべきメッセージ", role: "user" })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toBe(0)
    expect(state.sessionTitle).toBeUndefined()

    h1.dispose()
    h2.dispose()
  })
})
