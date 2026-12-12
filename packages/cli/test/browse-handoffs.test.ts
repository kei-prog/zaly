import type { ToolCallPart } from "@zaly/ai"
import type { BlockedStatus } from "../src/app/program-status.ts"

import { signal } from "@zaly/tui"
import { expect, test, vi } from "vitest"
import { BrowseHandoffs } from "../src/app/browse-handoffs.ts"

const call: ToolCallPart = {
  id: "tool-1",
  name: "mcp__browse__execute",
  type: "tool-call",
  params: { tab: 42, code: "await handoff('Sign in')" },
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 2000
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for handoff")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function setup() {
  const notify = vi.fn<(text: string, opts: { keep: () => boolean }) => void>()
  const browseBlocked = signal<BlockedStatus | undefined>(undefined)
  const tabs = [{ tab: 43, id: "other", handoff: { message: "Other session" } }]
  const read = vi.fn(async () => tabs)
  const watcher = new BrowseHandoffs({ notify, browseBlocked }, read, 5)
  return { watcher, notify, tabs, read, browseBlocked }
}

test("only a live handoff on the requested tab blocks Zaly and keeps its notice visible", async () => {
  const { watcher, notify, tabs, read, browseBlocked } = setup()
  try {
    watcher.track(call)
    await until(() => read.mock.calls.length > 0)
    expect(notify).not.toHaveBeenCalled()
    tabs.push({ tab: 42, id: "work", handoff: { message: "Sign in" } })
    await until(() => browseBlocked.get()?.msg === "Sign in")
    expect(notify).toHaveBeenCalledTimes(1)
    const [text, { keep }] = notify.mock.calls[0]
    expect(text).toContain("Sign in")
    expect(keep()).toBe(true)
    tabs.pop()
    await until(() => !keep())
    expect(browseBlocked.get()).toBeUndefined()
  } finally {
    watcher.clear()
  }
})

test("direct browse handoffs use named tabs and clear on tool completion", async () => {
  const { watcher, browseBlocked } = setup()
  try {
    watcher.track({ ...call, name: "mcp__browse__handoff", params: { tab: "other" } })
    await until(() => browseBlocked.get()?.kind === "question")
    watcher.finish(call.id)
    expect(browseBlocked.get()).toBeUndefined()
  } finally {
    watcher.clear()
  }
})

test("ordinary browser calls and unscoped requests do not start polling", async () => {
  const { watcher, read } = setup()
  watcher.track({ ...call, params: { tab: 42, code: "await snapshot()" } })
  watcher.track({ ...call, params: { code: "await handoff('Sign in')" } })
  watcher.track({ ...call, name: "another_tool" })
  await new Promise((resolve) => setTimeout(resolve, 20))
  watcher.clear()
  expect(read).not.toHaveBeenCalled()
})
