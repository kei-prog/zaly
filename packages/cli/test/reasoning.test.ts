import type { App } from "../src/app/app.ts"

import { WidgetCollection } from "@zaly/plugin/widgets"
import { Emitter } from "@zaly/shared"
import { expect, test, vi } from "vitest"
import { appActions } from "../src/app/actions.ts"
import { messageWidgets } from "../src/app/message.ts"
import {
  createReasoningVisibility,
  shouldShowReasoning,
  stripReasoningMarkers,
} from "../src/app/widgets/reasoning.ts"

test("strips inline and standalone reasoning summary markers", () => {
  expect(
    stripReasoningMarkers(`Investigating subagent usage

<!-- -->**Searching repository**
<!-- -->`)
  ).toBe(`Investigating subagent usage

**Searching repository**`)
})

test("shouldShowReasoning prefers session signal over config and defaults to true", () => {
  expect(shouldShowReasoning({})).toBe(true)
  expect(shouldShowReasoning({ $: { ui: { reasoning: false } } })).toBe(false)
  expect(shouldShowReasoning({ $: { ui: { reasoning: false } }, showReasoning: true })).toBe(true)
  expect(shouldShowReasoning({ $: { ui: { reasoning: true } }, showReasoning: false })).toBe(false)
})

test("messageWidgets honors session showReasoning override", () => {
  let showReasoning = false
  const app = {
    $: { ui: { collapsedTools: [], reasoning: true } },
    ctx: { widgets: new WidgetCollection() },
    get showReasoning() {
      return showReasoning
    },
  } as unknown as App

  const messages = [
    {
      content: [
        { text: "internal thought", type: "reasoning" as const },
        { text: "final answer", type: "text" as const },
      ],
      id: "m1",
      role: "assistant" as const,
    },
  ]

  expect(messageWidgets(messages, app)[0]?.widgets).toHaveLength(1)
  showReasoning = true
  expect(messageWidgets(messages, app)[0]?.widgets).toHaveLength(2)
})

test("/thinking toggles session visibility and persists to user config only with --save", async () => {
  let shown = true
  const notify = vi.fn()
  const update = vi.fn(async (patch: { ui?: { reasoning?: boolean } }) => {
    if (patch.ui?.reasoning !== undefined) app.$.ui.reasoning = patch.ui.reasoning
  })
  const app = {
    $: { ui: { reasoning: true } },
    ctx: { config: { update } },
    notify,
    renderer: { terminal: { mouse: false } },
    setShowReasoning(visible: boolean) {
      shown = visible
    },
    get showReasoning() {
      return shown
    },
  } as unknown as App

  const action = appActions({ app })["app.thinking"]
  const fn = action.fn!

  await fn({ args: {}, id: "app.thinking", source: "input" } as never)
  expect(shown).toBe(false)
  expect(update).not.toHaveBeenCalled()
  expect(notify).toHaveBeenLastCalledWith("Thinking messages **hidden** (this session).", {
    level: "info",
  })

  await fn({ args: { mode: "show" }, id: "app.thinking", source: "input" } as never)
  expect(shown).toBe(true)
  expect(update).not.toHaveBeenCalled()

  await fn({
    args: { mode: "off", save: true },
    id: "app.thinking",
    source: "input",
  } as never)
  expect(shown).toBe(false)
  expect(update).toHaveBeenCalledWith({ ui: { reasoning: false } }, "user")
  expect(notify).toHaveBeenLastCalledWith("Thinking messages **hidden** (saved as default).", {
    level: "info",
  })

  await fn({ args: { mode: "bogus" }, id: "app.thinking", source: "input" } as never)
  expect(shown).toBe(false)
  expect(notify).toHaveBeenLastCalledWith(
    "Unknown thinking option `bogus`. Use `toggle`, `on`, `off`, `show`, or `hide`.",
    { level: "warn" }
  )
})

test("createReasoningVisibility keeps baseline synced across update and refresh events", async () => {
  const emitter = new Emitter<{ refresh: Record<string, never>; update: Record<string, never> }>()
  const state = { ui: { reasoning: true } }
  const config = {
    get $() {
      return state
    },
    on: emitter.on.bind(emitter),
  }
  const vis = createReasoningVisibility(config)
  expect(vis.get()).toBe(true)

  // Save `/thinking off -s`: updates config and emits `update` (not `refresh`).
  vis.set(false)
  state.ui.reasoning = false
  await emitter.emit("update", {})
  expect(vis.get()).toBe(false)

  // Session override `/thinking on`, then an unrelated `/config` refresh must keep it shown.
  vis.set(true)
  await emitter.emit("refresh", {})
  expect(vis.get()).toBe(true)

  // Unrelated config `update` also preserves the session override.
  await emitter.emit("update", {})
  expect(vis.get()).toBe(true)

  // Explicit change to ui.reasoning on refresh syncs visibility again.
  state.ui.reasoning = true
  await emitter.emit("refresh", {})
  expect(vis.get()).toBe(true)
  state.ui.reasoning = false
  await emitter.emit("refresh", {})
  expect(vis.get()).toBe(false)
})
