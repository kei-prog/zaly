import type { Node, RenderCtx } from "@zaly/tui"
import type { KeyEvent } from "@zaly/tui/keys"
import type { InputRouter } from "../../tui/src/input/router.ts"
import type { AcpCreateElicitationParams, AcpCreateElicitationResult } from "../src/acp/types.ts"
import type { App } from "../src/app/app.ts"

import { stripAnsi } from "@zaly/shared/ansi"
import { createCtx } from "@zaly/tui"
import { afterEach, expect, test, vi } from "vitest"
import { defaultActions } from "../../tui/src/input/defaults.ts"
import { mockMountCtx } from "../../tui/test/renderer/mock.ts"
import {
  buildElicitationContent,
  createInitialDrafts,
  formatElicitationSummary,
  parseElicitationForm,
  validateQuestionDraft,
} from "../src/acp/elicitation.ts"
import { askElicitation } from "../src/app/elicitation.ts"
import { computeElicitationOptionRows, elicitationOverlay } from "../src/app/widgets/elicitation.ts"

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).toReversed()) fn()
  vi.restoreAllMocks()
})

function keyEvent(
  name: string,
  opts: Partial<Omit<KeyEvent, "name">> = {}
): { event: KeyEvent; type: "key" } {
  return {
    event: {
      alt: false,
      ctrl: false,
      meta: false,
      name,
      shift: false,
      ...opts,
    },
    type: "key",
  }
}

function charKey(ch: string): { event: KeyEvent; type: "key" } {
  return keyEvent(ch, { text: ch })
}

async function renderPlain(node: Node, ctx: RenderCtx): Promise<string> {
  const rows = await node.render(ctx)
  return stripAnsi(rows.join("\n"))
}

function createMountedOverlay(req: AcpCreateElicitationParams, signal?: AbortSignal) {
  let resolved: AcpCreateElicitationResult | undefined
  let removed = false
  const mountCtx = mockMountCtx("overlay", {
    overlay: {
      add: () => {},
      remove: (node) => {
        removed = true
        if (node.mounted) node.unmount()
      },
    },
  })
  mountCtx.actions.register(defaultActions)

  const node = elicitationOverlay(req, {
    maxOptionRows: 6,
    onResolve: (result) => {
      resolved = result
    },
    signal,
  }).show()

  node.mount(mountCtx)
  cleanups.push(() => {
    if (node.mounted) node.unmount()
  })

  const router = mountCtx.input.events as InputRouter
  const dispatch = (ev: { event: KeyEvent; type: "key" }) => router.dispatch(ev)
  const typeText = (str: string) => {
    for (const ch of str) {
      dispatch(charKey(ch))
    }
  }

  return {
    dispatch,
    get removed() {
      return removed
    },
    get resolved() {
      return resolved
    },
    mountCtx,
    node,
    typeText,
  }
}

const AGY_TWO_QUESTIONS: AcpCreateElicitationParams = {
  message: "The agent has 2 questions.",
  mode: "form",
  requestedSchema: {
    properties: {
      q1: {
        oneOf: [
          { const: "1", title: "赤" },
          { const: "2", title: "青" },
        ],
        title: "色",
        type: "string",
      },
      q1_other: {
        description: "Optional free-form answer to: 色",
        title: "Other",
        type: "string",
      },
      q2: {
        items: {
          anyOf: [
            { const: "1", title: "りんご" },
            { const: "2", title: "みかん" },
            { const: "3", title: "バナナ" },
          ],
        },
        title: "果物",
        type: "array",
      },
      q2_other: {
        description: "Optional free-form answer to: 果物",
        title: "Other",
        type: "string",
      },
    },
    type: "object",
  },
  sessionId: "sess-1",
  toolCallId: "call-1",
}

const AGY_SINGLE_QUESTION: AcpCreateElicitationParams = {
  message: "The agent has a question.",
  mode: "form",
  requestedSchema: {
    properties: {
      q1: {
        oneOf: [
          { const: "1", title: "赤" },
          { const: "2", title: "青" },
        ],
        title: "好きな色は？",
        type: "string",
      },
      q1_other: {
        description: "Optional free-form answer to: 好きな色は？",
        title: "Other",
        type: "string",
      },
    },
    type: "object",
  },
  sessionId: "sess-1",
  toolCallId: "call-single",
}

test("parseElicitationForm folds agy *_other and claude *_custom companions into parent questions", () => {
  const agyForm = parseElicitationForm(AGY_TWO_QUESTIONS)
  expect(agyForm.mode).toBe("form")
  expect(agyForm.questions).toHaveLength(2)
  expect(agyForm.questions[0]).toMatchObject({
    key: "q1",
    kind: "single",
    otherKey: "q1_other",
    prompt: "色",
  })
  expect(agyForm.questions[1]).toMatchObject({
    key: "q2",
    kind: "multi",
    otherKey: "q2_other",
    prompt: "果物",
  })

  const claudeReq: AcpCreateElicitationParams = {
    message: "Which database should we use?",
    mode: "form",
    requestedSchema: {
      properties: {
        question_0: {
          oneOf: [
            {
              _meta: {
                "_claude/askUserQuestionOption": { preview: "CREATE TABLE items (id INT);" },
              },
              const: "PostgreSQL",
              description: "Full SQL support",
              title: "PostgreSQL",
            },
            { const: "SQLite", description: "Embedded file DB", title: "SQLite" },
          ],
          title: "Database",
          type: "string",
        },
        question_0_custom: {
          description: "Type your own answer",
          title: "Other",
          type: "string",
        },
      },
      type: "object",
    },
    sessionId: "sess-c",
    toolCallId: "call-c",
  }

  const claudeForm = parseElicitationForm(claudeReq)
  expect(claudeForm.questions).toHaveLength(1)
  expect(claudeForm.questions[0]).toMatchObject({
    header: "Database",
    key: "question_0",
    kind: "single",
    otherKey: "question_0_custom",
    prompt: "Which database should we use?",
  })
  expect(claudeForm.questions[0].options?.[0]).toMatchObject({
    description: "Full SQL support",
    label: "PostgreSQL",
    preview: "CREATE TABLE items (id INT);",
    value: "PostgreSQL",
  })
})

test("validateQuestionDraft and buildElicitationContent validate required, integer, bounds, and format summaries", () => {
  const req: AcpCreateElicitationParams = {
    message: "Configure worker",
    mode: "form",
    requestedSchema: {
      properties: {
        enabled: { default: true, title: "Enabled", type: "boolean" },
        name: { minLength: 3, title: "Worker name", type: "string" },
        retries: { maximum: 5, minimum: 1, title: "Retries", type: "integer" },
      },
      required: ["name", "retries"],
      type: "object",
    },
  }
  const form = parseElicitationForm(req)
  const drafts = createInitialDrafts(form.questions)

  expect(validateQuestionDraft(form.questions[1], drafts[1])).toBe("This field is required.")
  drafts[1].textValue = "ab"
  expect(validateQuestionDraft(form.questions[1], drafts[1])).toContain("at least 3")
  drafts[1].textValue = "alpha"
  expect(validateQuestionDraft(form.questions[1], drafts[1])).toBeUndefined()

  drafts[2].textValue = "2.5"
  expect(validateQuestionDraft(form.questions[2], drafts[2])).toContain("integer")
  drafts[2].textValue = "9"
  expect(validateQuestionDraft(form.questions[2], drafts[2])).toContain("at most 5")
  drafts[2].textValue = "3"
  expect(validateQuestionDraft(form.questions[2], drafts[2])).toBeUndefined()

  const content = buildElicitationContent(form.questions, drafts)
  expect(content).toEqual({ enabled: true, name: "alpha", retries: 3 })

  expect(
    formatElicitationSummary(AGY_TWO_QUESTIONS, {
      action: "accept",
      content: { q1: "2", q2: ["1", "3"], q2_other: "ぶどう" },
    })
  ).toBe("色: 青\n果物: りんご, バナナ, ぶどう")
  expect(formatElicitationSummary(AGY_SINGLE_QUESTION, { action: "decline" })).toBe("Skipped")
  expect(formatElicitationSummary(AGY_SINGLE_QUESTION, { action: "cancel" })).toBe("Cancelled")
})

test("elicitationOverlay handles single-question keyboard navigation and quick numeric pick", async () => {
  const ctx = await createCtx({ width: 90 })

  // Move down with `j` and submit with `enter`
  const h1 = createMountedOverlay(AGY_SINGLE_QUESTION)
  const rendered = await renderPlain(h1.node, ctx)
  expect(rendered).toContain("好きな色は？")
  expect(rendered).toContain("1. 赤")
  expect(rendered).toContain("2. 青")
  expect(rendered).toContain("3. Other")
  expect(rendered).not.toContain("[Submit]")
  expect(rendered).not.toContain("Accept")
  expect(rendered).not.toContain("Decline")

  h1.dispatch(charKey("j"))
  h1.dispatch(keyEvent("enter"))
  expect(h1.resolved).toEqual({ action: "accept", content: { q1: "2" } })
  expect(h1.removed).toBe(true)

  // Quick pick via number key `1`
  const h2 = createMountedOverlay(AGY_SINGLE_QUESTION)
  h2.dispatch(charKey("1"))
  expect(h2.resolved).toEqual({ action: "accept", content: { q1: "1" } })
})

test("elicitationOverlay lets users type j/k/h/l/d and CJK into Other input without triggering list shortcuts", async () => {
  const ctx = await createCtx({ width: 90 })
  const h = createMountedOverlay(AGY_SINGLE_QUESTION)

  // Press `3` to open Other inline editor
  h.dispatch(charKey("3"))
  await h.node.render(ctx)

  // Type letters that collide with vim/skip shortcuts (`j`, `k`, `h`, `l`, `d`) + CJK
  h.typeText("jkhl-d 緑")
  expect(h.resolved).toBeUndefined()

  // Press Esc once -> leaves inline editor back to option list without cancelling whole form
  h.dispatch(keyEvent("esc"))
  await h.node.render(ctx)
  expect(h.resolved).toBeUndefined()

  // Re-open Other (`3`), type custom text, and press Enter -> submits only `q1_other`
  h.dispatch(charKey("3"))
  await h.node.render(ctx)
  h.typeText("jkhl 緑")
  h.dispatch(keyEvent("enter"))

  expect(h.resolved).toEqual({
    action: "accept",
    content: { q1_other: "jkhl 緑" },
  })
})

test("elicitationOverlay completes a multi-question flow with single-select, multi-select toggles, Other, back-nav, and review submit", async () => {
  const ctx = await createCtx({ width: 100 })
  const h = createMountedOverlay(AGY_TWO_QUESTIONS)

  const step1 = await renderPlain(h.node, ctx)
  expect(step1).toContain("1 色")
  expect(step1).toContain("2 果物")
  expect(step1).toContain("[Submit]")
  expect(step1).not.toContain("Accept")
  expect(step1).not.toContain("Decline")

  // Q1: pick `1` (赤) -> advances automatically to Q2
  h.dispatch(charKey("1"))
  const step2 = await renderPlain(h.node, ctx)
  expect(step2).toContain("果物")
  expect(step2).toContain("(multi-select)")

  // Q2: toggle option 1 (りんご) with space, move down twice to 3 (バナナ) and toggle with `3`
  h.dispatch(keyEvent("space"))
  h.dispatch(charKey("3"))

  // Open Other (`4`), type `ぶどう`, press Enter to save Other back into Q2 list
  h.dispatch(charKey("4"))
  await h.node.render(ctx)
  h.typeText("ぶどう")
  h.dispatch(keyEvent("enter"))
  const step2WithOther = await renderPlain(h.node, ctx)
  expect(step2WithOther).toContain("Other: ぶどう")

  // Press Enter on Q2 (even while cursor is on already-filled Other) -> advances to Submit review
  h.dispatch(keyEvent("enter"))
  const review = await renderPlain(h.node, ctx)
  expect(review).toContain("Review & submit answers")
  expect(review).toContain("赤")
  expect(review).toContain("りんご, バナナ, ぶどう")

  // Jump back to Q1 via `1`, change answer to `2` (青) -> moves to Q2, then Ctrl-S submits immediately
  h.dispatch(charKey("1"))
  await h.node.render(ctx)
  h.dispatch(charKey("2"))
  await h.node.render(ctx)
  h.dispatch(keyEvent("s", { ctrl: true }))

  expect(h.resolved).toEqual({
    action: "accept",
    content: {
      q1: "2",
      q2: ["1", "3"],
      q2_other: "ぶどう",
    },
  })
})

test("elicitationOverlay supports decline via `d`, cancel via Esc, and external AbortSignal", () => {
  const hDecline = createMountedOverlay(AGY_SINGLE_QUESTION)
  hDecline.dispatch(charKey("d"))
  expect(hDecline.resolved).toEqual({ action: "decline" })

  const hCancel = createMountedOverlay(AGY_SINGLE_QUESTION)
  hCancel.dispatch(keyEvent("esc"))
  expect(hCancel.resolved).toEqual({ action: "cancel" })

  const ac = new AbortController()
  const hAbort = createMountedOverlay(AGY_SINGLE_QUESTION, ac.signal)
  ac.abort()
  expect(hAbort.resolved).toEqual({ action: "cancel" })
  expect(hAbort.removed).toBe(true)

  // Direct unmount must settle without re-entrant unmount error
  const hUnmount = createMountedOverlay(AGY_SINGLE_QUESTION)
  expect(() => hUnmount.node.unmount()).not.toThrow()
  expect(hUnmount.resolved).toEqual({ action: "cancel" })
})

test("elicitationOverlay enforces validation on required number fields before submitting", async () => {
  const ctx = await createCtx({ width: 90 })
  const req: AcpCreateElicitationParams = {
    message: "Enter count",
    mode: "form",
    requestedSchema: {
      properties: {
        count: { maximum: 10, minimum: 1, title: "Count", type: "integer" },
      },
      required: ["count"],
      type: "object",
    },
  }
  const h = createMountedOverlay(req)
  await h.node.render(ctx)

  // Invalid non-integer -> blocked with error message
  h.typeText("99")
  h.dispatch(keyEvent("enter"))
  expect(h.resolved).toBeUndefined()
  const errRender = await renderPlain(h.node, ctx)
  expect(errRender).toContain("at most 10")

  // Clear and enter valid value `4`
  h.dispatch(keyEvent("backspace"))
  h.dispatch(keyEvent("backspace"))
  h.typeText("4")
  h.dispatch(keyEvent("enter"))
  expect(h.resolved).toEqual({ action: "accept", content: { count: 4 } })
})

test("askElicitation serializes concurrent requests, sets question blocked status, suspends picker, and restores focus", async () => {
  expect(computeElicitationOptionRows(20)).toBe(6)
  expect(computeElicitationOptionRows(40)).toBe(10)

  const mountCtx = mockMountCtx("overlay")
  mountCtx.actions.register(defaultActions)

  const blockedEvents: { kind: string; msg?: string }[] = []
  const opened: ReturnType<typeof elicitationOverlay>[] = []
  const suspend = vi.fn()
  const resume = vi.fn()
  const focusComposer = vi.fn()
  let pickerOpen = true

  const app = {
    composer: { input: { focus: focusComposer } },
    isExiting: () => false,
    picker: {
      isOpen: () => pickerOpen,
      resume,
      suspend,
    },
    renderer: {
      overlay: {
        close: (node: ReturnType<typeof elicitationOverlay>) => {
          if (node.mounted) node.unmount()
        },
        open: (create: () => ReturnType<typeof elicitationOverlay>) => {
          const node = create().show()
          node.mount(mountCtx)
          opened.push(node)
          return node
        },
      },
      terminal: { rows: 32 },
    },
    withBlocked: async <T>(kind: string, msg: string | undefined, fn: () => Promise<T>) => {
      blockedEvents.push({ kind, msg })
      return await fn()
    },
  } as unknown as App

  const p1 = askElicitation(AGY_SINGLE_QUESTION, app)
  const p2 = askElicitation(AGY_TWO_QUESTIONS, app)

  // Wait for first overlay to open; second must stay queued until first settles
  await Promise.resolve()
  await Promise.resolve()
  expect(opened).toHaveLength(1)
  expect(suspend).toHaveBeenCalledTimes(1)
  expect(blockedEvents).toEqual([{ kind: "question", msg: "好きな色は？" }])

  const router = mountCtx.input.events as InputRouter

  // Answer first overlay (`2` -> 青)
  pickerOpen = false
  router.dispatch(charKey("2"))
  expect(await p1).toEqual({ action: "accept", content: { q1: "2" } })
  expect(resume).toHaveBeenCalledTimes(1)

  // Second overlay opens next; decline it (`d`) and confirm composer focus restores
  await Promise.resolve()
  await Promise.resolve()
  expect(opened).toHaveLength(2)
  expect(blockedEvents[1]).toEqual({ kind: "question", msg: "色 (+1 more)" })
  router.dispatch(charKey("d"))
  expect(await p2).toEqual({ action: "decline" })
  expect(focusComposer).toHaveBeenCalledTimes(1)
})
