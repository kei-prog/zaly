import type { BlockedStatus } from "../src/app/program-status.ts"
import type { AppState } from "../src/types.ts"

import { createStore, signal } from "@zaly/tui"
import { describe, expect, test } from "vitest"
import {
  attachProgramStatus,
  formatOsc7501,
  isOsc7501Enabled,
  previewStatusLine,
} from "../src/app/program-status.ts"

function decodeB64(value: string): string {
  return Buffer.from(value, "base64").toString("utf8")
}

function parseOsc7501(seq: string): Record<string, string> {
  expect(seq.startsWith("\x1b]7501;")).toBe(true)
  expect(seq.endsWith("\x1b\\")).toBe(true)
  const body = seq.slice("\x1b]7501;".length, -"\x1b\\".length)
  const out: Record<string, string> = {}
  for (const part of body.split(":")) {
    const idx = part.indexOf("=")
    if (idx > 0) out[part.slice(0, idx)] = part.slice(idx + 1)
  }
  return out
}

function makeState(overrides: Partial<AppState> = {}) {
  return createStore<AppState>({
    busy: true,
    cwd: "/tmp/project",
    footer: { left: [], right: [] },
    loading: true,
    scroll: { below: 0, offset: 0, total: 0 },
    status: "loading",
    ...overrides,
  })
}

describe("formatOsc7501", () => {
  test("encodes state, app, kind, progress, and base64 title/msg", () => {
    const seq = formatOsc7501({
      app: "zaly",
      msg: "テスト実行中: hello\nsecond line",
      progress: 42.6,
      state: "working",
      title: "Session Title",
    })
    const parsed = parseOsc7501(seq)
    expect(parsed.state).toBe("working")
    expect(parsed.app).toBe("zaly")
    expect(parsed.progress).toBe("43")
    expect(decodeB64(parsed.title!)).toBe("Session Title")
    expect(decodeB64(parsed.msg!)).toBe("テスト実行中: hello")
  })

  test("includes kind only when blocked and emits minimal clear sequence", () => {
    const blocked = parseOsc7501(
      formatOsc7501({ app: "zaly", kind: "permission", msg: "Run bash", state: "blocked" })
    )
    expect(blocked.state).toBe("blocked")
    expect(blocked.kind).toBe("permission")
    expect(decodeB64(blocked.msg!)).toBe("Run bash")

    const nonBlocked = parseOsc7501(
      formatOsc7501({ app: "zaly", kind: "permission", state: "working" })
    )
    expect(nonBlocked.kind).toBeUndefined()

    expect(formatOsc7501({ state: "clear" })).toBe("\x1b]7501;state=clear\x1b\\")
  })

  test("sanitizes control chars and truncates long preview lines", () => {
    expect(previewStatusLine("\n  \x1b[31mhi\t\tthere  \nnext")).toBe("[31mhi there")
    const truncated = previewStatusLine("a".repeat(20), 10)
    expect(truncated).toBe("aaaaaaaaa…")
  })

  test("respects ZALY_OSC7501 opt-out values", () => {
    expect(isOsc7501Enabled({})).toBe(true)
    expect(isOsc7501Enabled({ ZALY_OSC7501: "on" })).toBe(true)
    expect(isOsc7501Enabled({ ZALY_OSC7501: "off" })).toBe(false)
    expect(isOsc7501Enabled({ ZALY_OSC7501: "0" })).toBe(false)
    expect(isOsc7501Enabled({ ZALY_OSC7501: "false" })).toBe(false)
  })
})

describe("attachProgramStatus", () => {
  test("transitions startup -> idle -> working -> blocked -> working -> done -> error -> clear", () => {
    const state = makeState()
    const blocked = signal<BlockedStatus | undefined>(undefined)
    const writes: string[] = []

    const handle = attachProgramStatus({
      env: {},
      getBlocked: () => blocked.get(),
      state,
      writer: { write: (s) => writes.push(s) },
    })

    // Initial startup stays idle with app=zaly so the sidebar shows the Zaly icon without false working/done chimes.
    expect(writes).toHaveLength(1)
    expect(parseOsc7501(writes[0]!)).toEqual({ app: "zaly", state: "idle" })

    // Finishing startup without user work stays idle (deduplicated).
    state.loading = false
    state.busy = false
    state.status = "ready"
    expect(writes).toHaveLength(1)

    // User submits a prompt -> working.
    state.sessionTitle = "Omarex Zaly Integration"
    state.status = "streaming"
    state.busy = true
    state.loading = true
    expect(writes).toHaveLength(2)
    const working = parseOsc7501(writes[1]!)
    expect(working.state).toBe("working")
    expect(working.app).toBe("zaly")
    expect(decodeB64(working.msg!)).toBe("Omarex Zaly Integration")

    // Permission dialog opens -> blocked.
    blocked.set({ kind: "permission", msg: "Run bash: ls" })
    expect(writes).toHaveLength(3)
    const perm = parseOsc7501(writes[2]!)
    expect(perm.state).toBe("blocked")
    expect(perm.kind).toBe("permission")
    expect(decodeB64(perm.msg!)).toBe("Run bash: ls")

    // Permission resolved while still running -> back to working.
    blocked.set(undefined)
    expect(writes).toHaveLength(4)
    expect(parseOsc7501(writes[3]!).state).toBe("working")

    // Turn finishes -> done with first line of reply.
    state.lastReplyText = "完了しました！\n詳細は以下です。"
    state.busy = false
    state.loading = false
    state.status = "ready"
    expect(writes).toHaveLength(5)
    const done = parseOsc7501(writes[4]!)
    expect(done.state).toBe("done")
    expect(decodeB64(done.msg!)).toBe("完了しました！")

    // Error state -> error with message.
    state.lastError = "Quota exceeded"
    state.status = "error"
    expect(writes).toHaveLength(6)
    const err = parseOsc7501(writes[5]!)
    expect(err.state).toBe("error")
    expect(decodeB64(err.msg!)).toBe("Quota exceeded")

    // Dispose clears the status record.
    handle.dispose()
    expect(writes).toHaveLength(7)
    expect(writes[6]).toBe("\x1b]7501;state=clear\x1b\\")

    // Idempotent dispose does not emit again.
    handle.dispose()
    expect(writes).toHaveLength(7)
  })

  test("does not emit anything when ZALY_OSC7501=off", () => {
    const state = makeState({ busy: false, loading: false, status: "ready" })
    const writes: string[] = []
    const handle = attachProgramStatus({
      env: { ZALY_OSC7501: "off" },
      getBlocked: () => undefined,
      state,
      writer: { write: (s) => writes.push(s) },
    })
    state.status = "streaming"
    state.busy = true
    state.loading = true
    handle.dispose()
    expect(writes).toHaveLength(0)
  })
})
