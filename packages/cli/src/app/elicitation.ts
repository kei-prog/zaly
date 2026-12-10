import type { AcpCreateElicitationParams, AcpCreateElicitationResult } from "../acp/types.ts"
import type { App } from "./app.ts"

import { cleanText } from "@zaly/shared/text"
import { parseElicitationForm } from "../acp/elicitation.ts"
import { computeElicitationOptionRows, elicitationOverlay } from "./widgets/elicitation.ts"

const elicitationQueues = new WeakMap<App, Promise<void>>()

function withQuestionBlocked<T>(app: App, msg: string, fn: () => Promise<T>): Promise<T> {
  return typeof app.withBlocked === "function" ? app.withBlocked("question", msg, fn) : fn()
}

function blockedMessage(req: AcpCreateElicitationParams): string {
  const form = parseElicitationForm(req)
  if (form.questions.length === 1) {
    return cleanText(form.questions[0].prompt)
  }
  if (form.questions.length > 1) {
    return `${cleanText(form.questions[0].prompt)} (+${form.questions.length - 1} more)`
  }
  return cleanText(form.message)
}

function runSerialized<T>(app: App, task: () => Promise<T>): Promise<T> {
  const prev = elicitationQueues.get(app) ?? Promise.resolve()
  const next = prev.then(task, task)
  const settled = next.then(
    () => undefined,
    () => undefined
  )
  elicitationQueues.set(app, settled)
  return next
}

/**
 * Present an interactive Zaly overlay for an ACP `elicitation/create` request.
 * Serializes concurrent prompts, suspends any open picker, reports Rex/Omarex
 * OSC 7501 `blocked(kind=question)` status, and restores composer focus on close.
 */
export function askElicitation(
  req: AcpCreateElicitationParams,
  app: App,
  signal?: AbortSignal
): Promise<AcpCreateElicitationResult> {
  if (signal?.aborted) {
    return Promise.resolve({ action: "cancel" })
  }

  return runSerialized(app, async () => {
    if (signal?.aborted || (typeof app.isExiting === "function" && app.isExiting())) {
      return { action: "cancel" }
    }

    const msg = blockedMessage(req)
    return await withQuestionBlocked(app, msg, async () => {
      const pickerWasOpen = app.picker.isOpen()
      if (pickerWasOpen) app.picker.suspend()

      const { promise, resolve } = Promise.withResolvers<AcpCreateElicitationResult>()
      const node = app.renderer.overlay.open(() =>
        elicitationOverlay(req, {
          maxOptionRows: () => computeElicitationOptionRows(app.renderer.terminal.rows || 30),
          onResolve: resolve,
          signal,
        })
      )

      try {
        return await promise
      } finally {
        if (node.mounted) {
          app.renderer.overlay.close(node)
        }
        if (pickerWasOpen) {
          app.picker.resume()
        } else {
          app.composer.input.focus()
        }
      }
    })
  })
}
