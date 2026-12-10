import type { RenderCtx } from "@zaly/tui"
import type { Input } from "@zaly/tui/widgets/input"
import type { Overlay } from "@zaly/tui/widgets/overlay"
import type {
  ElicitationAnswerDraft,
  ElicitationQuestion,
  ParsedElicitationForm,
} from "../../acp/elicitation.ts"
import type { AcpCreateElicitationParams, AcpCreateElicitationResult } from "../../acp/types.ts"

import { fitAnsi, stringWidth, truncateAnsi } from "@zaly/shared/ansi"
import { cleanText } from "@zaly/shared/text"
import { effect, memo, signal } from "@zaly/tui"
import { box } from "@zaly/tui/widgets/box"
import { divider } from "@zaly/tui/widgets/divider"
import { input } from "@zaly/tui/widgets/input"
import { overlay } from "@zaly/tui/widgets/overlay"
import { show } from "@zaly/tui/widgets/show"
import { text } from "@zaly/tui/widgets/text"
import {
  buildElicitationContent,
  createInitialDrafts,
  formatDraftAnswer,
  isQuestionAnswered,
  parseElicitationForm,
  validateQuestionDraft,
} from "../../acp/elicitation.ts"

export type ElicitationOverlayOpts = {
  maxOptionRows?: number | (() => number)
  onResolve: (result: AcpCreateElicitationResult) => void
  signal?: AbortSignal
}

const DEFAULT_MAX_OPTION_ROWS = 8
const OVERLAY_CHROME_ROWS = 14

export function computeElicitationOptionRows(terminalRows: number): number {
  const rows = terminalRows > 0 ? terminalRows : 30
  return Math.max(4, Math.min(10, rows - OVERLAY_CHROME_ROWS))
}

type ListChoice =
  | {
      description?: string
      kind: "bool"
      label: string
      value: boolean
    }
  | {
      description?: string
      kind: "option"
      label: string
      preview?: string
      value: string
    }
  | {
      description?: string
      kind: "other"
      label: string
    }

function choicesForQuestion(q: ElicitationQuestion): ListChoice[] {
  if (q.kind === "boolean") {
    return [
      { kind: "bool", label: "Yes", value: true },
      { kind: "bool", label: "No", value: false },
    ]
  }
  const items: ListChoice[] = []
  for (const opt of q.options ?? []) {
    const choice: Extract<ListChoice, { kind: "option" }> = {
      kind: "option",
      label: opt.label,
      value: opt.value,
    }
    if (opt.description) choice.description = opt.description
    if (opt.preview) choice.preview = opt.preview
    items.push(choice)
  }
  if (q.otherKey) {
    const other: Extract<ListChoice, { kind: "other" }> = {
      kind: "other",
      label: q.otherTitle ?? "Other",
    }
    if (q.otherDescription) other.description = q.otherDescription
    items.push(other)
  }
  return items
}

function isListQuestion(q: ElicitationQuestion | undefined): boolean {
  return q?.kind === "single" || q?.kind === "multi" || q?.kind === "boolean"
}

type Style = RenderCtx["style"]

function renderHint(style: Style, keys: string, label: string): string {
  return `${style.syntaxDelimiter.dim("<")}${style.syntaxSpecial.dim(keys)}${style.syntaxDelimiter.dim(">")} ${style.muted(label)}`
}

function formatQuestionBadge(style: Style, q: ElicitationQuestion): string {
  if (q.kind === "multi") return ` ${style.muted("(multi-select)")}`
  if (q.kind === "number") return ` ${style.muted(q.integer ? "(integer)" : "(number)")}`
  if (q.required) return ` ${style.warn("(required)")}`
  return ""
}

function formatChoiceMarker(style: Style, multi: boolean, selected: boolean): string {
  if (multi) {
    return selected ? style.mdListChecked("[x]") : style.mdListUnchecked("[ ]")
  }
  return selected ? style.success("●") : style.muted("○")
}

function formatReviewValue(style: Style, answer: string, err: string | undefined): string {
  if (err) return style.error(err)
  if (answer) return style.success(cleanText(answer))
  return style.muted("(skipped)")
}

/**
 * Interactive overlay for ACP `elicitation/create` requests (such as `agy`'s
 * `ask_question`, `claude`'s `AskUserQuestion`, and generic MCP form prompts).
 * Supports single/multi-question step tabs, single-select, multi-select toggles,
 * integrated inline `Other` free-text editing, text/number/boolean inputs, and
 * full keyboard navigation.
 */
export function elicitationOverlay(
  req: AcpCreateElicitationParams,
  opts: ElicitationOverlayOpts
): Overlay {
  const form: ParsedElicitationForm = parseElicitationForm(req)
  const questions = form.questions
  const hasMultipleSteps = questions.length > 1
  const totalSteps = hasMultipleSteps ? questions.length + 1 : 1
  const submitStepIndex = hasMultipleSteps ? questions.length : -1

  const drafts = signal<ElicitationAnswerDraft[]>(createInitialDrafts(questions))
  const step = signal(0)
  const cursors = signal<number[]>(questions.map(() => 0))
  const windowStarts = questions.map(() => 0)
  const editingOther = signal(false)
  const errorMsg = signal<string | undefined>(undefined)
  const confirmChoice = signal<0 | 1>(0) // For empty-schema or url mode: 0 = Accept, 1 = Decline

  let activeDirectInput: Input | undefined
  let activeOtherInput: Input | undefined
  let settled = false
  const overlayRef: { node?: Overlay } = {}

  const settle = (result: AcpCreateElicitationResult, removeOverlay = true): void => {
    if (settled) return
    settled = true
    opts.onResolve(result)
    if (removeOverlay) {
      const n = overlayRef.node
      if (n) n.ctx?.overlay.remove(n)
    }
  }

  const currentQuestion = memo((): ElicitationQuestion | undefined => {
    const idx = step.get()
    return idx >= 0 && idx < questions.length ? questions[idx] : undefined
  })

  const isSubmitStep = memo(() => hasMultipleSteps && step.get() === submitStepIndex)
  const isConfirmOnly = questions.length === 0

  const currentChoices = memo((): ListChoice[] => {
    const q = currentQuestion()
    if (!q || !isListQuestion(q)) return []
    return choicesForQuestion(q)
  })

  const activeCursor = memo((): number => {
    const idx = step.get()
    const choices = currentChoices()
    if (choices.length === 0) return 0
    const raw = cursors.get()[idx] ?? 0
    return Math.max(0, Math.min(choices.length - 1, raw))
  })

  const setCursor = (next: number): void => {
    const idx = step.get()
    const choices = currentChoices()
    if (choices.length === 0) return
    const wrapped = ((next % choices.length) + choices.length) % choices.length
    cursors.set((prev) => {
      const copy = [...prev]
      copy[idx] = wrapped
      return copy
    })
  }

  const updateDraft = (
    idx: number,
    patch: (prev: ElicitationAnswerDraft) => ElicitationAnswerDraft
  ): void => {
    drafts.set((prev) => {
      const copy = [...prev]
      if (copy[idx]) copy[idx] = patch(copy[idx])
      return copy
    })
  }

  const syncDirectInputDraft = (): void => {
    const q = currentQuestion()
    const idx = step.get()
    if (!q || (q.kind !== "text" && q.kind !== "number")) return
    if (!activeDirectInput) return
    const value = activeDirectInput.state.value ?? ""
    updateDraft(idx, (d) => ({ ...d, textValue: value }))
  }

  const syncOtherInputDraft = (): void => {
    const idx = step.get()
    if (!activeOtherInput) return
    const value = activeOtherInput.state.value ?? ""
    updateDraft(idx, (d) => ({ ...d, otherText: value }))
  }

  const focusAppropriateControl = (): void => {
    const n = overlayRef.node
    if (!n?.mounted) return
    const q = currentQuestion()
    if (editingOther.get() && activeOtherInput?.mounted) {
      activeOtherInput.focus()
      return
    }
    if (q && (q.kind === "text" || q.kind === "number") && activeDirectInput?.mounted) {
      activeDirectInput.focus()
      return
    }
    n.focus()
  }

  const goToStep = (nextIdx: number): void => {
    if (isConfirmOnly) return
    if (editingOther.get()) {
      syncOtherInputDraft()
      editingOther.set(false)
    } else {
      syncDirectInputDraft()
    }
    const clamped = ((nextIdx % totalSteps) + totalSteps) % totalSteps
    errorMsg.set(undefined)
    step.set(clamped)
    const nextQ = clamped < questions.length ? questions[clamped] : undefined
    if (nextQ && (nextQ.kind === "text" || nextQ.kind === "number") && activeDirectInput) {
      const val = drafts.get()[clamped]?.textValue ?? ""
      activeDirectInput.state.set({ cursor: val.length, value: val })
    }
    focusAppropriateControl()
  }

  const submitAll = (): void => {
    if (isConfirmOnly) {
      settle(confirmChoice.get() === 0 ? { action: "accept" } : { action: "decline" })
      return
    }
    if (editingOther.get()) {
      syncOtherInputDraft()
      editingOther.set(false)
    } else {
      syncDirectInputDraft()
    }

    const allDrafts = drafts.get()
    for (let i = 0; i < questions.length; i++) {
      const err = validateQuestionDraft(questions[i], allDrafts[i])
      if (err) {
        errorMsg.set(err)
        step.set(i)
        const q = questions[i]
        if ((q.kind === "text" || q.kind === "number") && activeDirectInput) {
          const val = allDrafts[i]?.textValue ?? ""
          activeDirectInput.state.set({ cursor: val.length, value: val })
        }
        focusAppropriateControl()
        return
      }
    }

    const content = buildElicitationContent(questions, allDrafts)
    settle({ action: "accept", content })
  }

  const advanceOrSubmit = (): void => {
    const idx = step.get()
    const q = currentQuestion()
    if (q) {
      const err = validateQuestionDraft(q, drafts.get()[idx])
      if (err) {
        errorMsg.set(err)
        return
      }
    }
    errorMsg.set(undefined)
    if (!hasMultipleSteps) {
      submitAll()
      return
    }
    if (idx < submitStepIndex) {
      goToStep(idx + 1)
    } else {
      submitAll()
    }
  }

  const openOtherEditor = (): void => {
    const q = currentQuestion()
    if (!q?.otherKey) return
    errorMsg.set(undefined)
    editingOther.set(true)
    if (activeOtherInput?.mounted) activeOtherInput.focus()
  }

  const commitOtherEditor = (): void => {
    const idx = step.get()
    const q = currentQuestion()
    const value = (activeOtherInput?.state.value ?? "").trim()
    editingOther.set(false)
    if (!q) {
      focusAppropriateControl()
      return
    }
    if (q.kind === "single") {
      updateDraft(idx, (d) => ({
        ...d,
        otherText: value,
        ...(value.length > 0 ? { singleValue: undefined } : {}),
      }))
      if (value.length > 0) {
        advanceOrSubmit()
        return
      }
      focusAppropriateControl()
      return
    }
    updateDraft(idx, (d) => ({ ...d, otherText: value }))
    focusAppropriateControl()
  }

  const cancelOtherEditor = (): void => {
    editingOther.set(false)
    focusAppropriateControl()
  }

  const toggleMultiOption = (idx: number, value: string): void => {
    updateDraft(idx, (d) => {
      const has = d.multiValues.includes(value)
      return {
        ...d,
        multiValues: has ? d.multiValues.filter((v) => v !== value) : [...d.multiValues, value],
      }
    })
  }

  const activateChoice = (choiceIdx: number, mode: "enter" | "quick" | "space"): void => {
    const idx = step.get()
    const q = currentQuestion()
    const choices = currentChoices()
    const choice = choices.at(choiceIdx)
    if (!q || !choice) return
    errorMsg.set(undefined)

    if (choice.kind === "other") {
      setCursor(choiceIdx)
      if (q.kind === "multi" && mode === "enter" && drafts.get()[idx]?.otherText.trim()) {
        advanceOrSubmit()
        return
      }
      openOtherEditor()
      return
    }

    if (choice.kind === "bool") {
      updateDraft(idx, (d) => ({ ...d, boolValue: choice.value }))
      if (mode === "enter" || mode === "quick") advanceOrSubmit()
      return
    }

    if (q.kind === "single") {
      updateDraft(idx, (d) => ({
        ...d,
        otherText: "",
        singleValue: choice.value,
      }))
      if (mode === "enter" || mode === "quick") advanceOrSubmit()
      return
    }

    if (q.kind === "multi") {
      if (mode === "space" || mode === "quick") {
        setCursor(choiceIdx)
        toggleMultiOption(idx, choice.value)
        return
      }
      // `enter` confirms the current multi-select question and advances/submits.
      advanceOrSubmit()
    }
  }

  const maxOptionRows = (): number => {
    const configured =
      typeof opts.maxOptionRows === "function" ? opts.maxOptionRows() : opts.maxOptionRows
    return Math.max(4, configured ?? DEFAULT_MAX_OPTION_ROWS)
  }

  // Tab bar for multi-question flows
  const tabBarNode = show({
    children: () =>
      text((ctx) => {
        const s = ctx.style
        const activeIdx = step.get()
        const allDrafts = drafts.get()
        const chips: string[] = questions.map((q, i) => {
          const answered = isQuestionAnswered(q, allDrafts[i])
          const label = cleanText(q.header ?? `Q${i + 1}`)
          const raw = answered ? `${i + 1} ${label} ✓` : `${i + 1} ${label}`
          if (i === activeIdx) return s.optionActive.bold(` ${raw} `)
          if (answered) return s.success(`[${raw}]`)
          return s.muted(`[${raw}]`)
        })
        chips.push(
          activeIdx === submitStepIndex ? s.optionActive.bold(" ✓ Submit ") : s.muted("[Submit]")
        )
        return truncateAnsi(chips.join(" "), Math.max(10, ctx.width))
      }),
    when: hasMultipleSteps,
  })

  // Question / card heading
  const headingNode = text((ctx) => {
    const s = ctx.style
    if (isConfirmOnly) {
      return s.title.bold(cleanText(form.message))
    }
    if (isSubmitStep()) {
      return s.title.bold("Review & submit answers")
    }
    const q = currentQuestion()
    if (!q) return ""
    return `${s.title.bold(cleanText(q.prompt))}${formatQuestionBadge(s, q)}`
  })

  // Optional description line
  const descriptionNode = show({
    children: () =>
      text((ctx) => {
        if (isConfirmOnly) {
          return form.url ? ctx.style.mdLink(cleanText(form.url)) : ""
        }
        const q = currentQuestion()
        if (!q?.description) return ""
        return ctx.style.muted(cleanText(q.description))
      }),
    when: memo(() => {
      if (isConfirmOnly) return Boolean(form.url)
      if (isSubmitStep()) return false
      return Boolean(currentQuestion()?.description)
    }),
  })

  // Selectable options list (single / multi / boolean)
  const optionsListNode = show({
    children: () =>
      text(
        (ctx) => {
          const s = ctx.style
          const q = currentQuestion()
          const idx = step.get()
          const choices = currentChoices()
          const draft = drafts.get().at(idx)
          if (!q || !draft || choices.length === 0) return ""

          const active = activeCursor()
          const cap = Math.min(maxOptionRows(), choices.length)
          let start = windowStarts[idx] ?? 0
          if (active < start) start = active
          else if (active >= start + cap) start = active - cap + 1
          start = Math.max(0, Math.min(Math.max(0, choices.length - cap), start))
          windowStarts[idx] = start

          const width = Math.max(12, ctx.width)
          const rows: string[] = []
          for (let i = start; i < start + cap; i++) {
            const c = choices[i]
            const isActive = i === active && !editingOther.get()
            const pointer = isActive ? s.accent("❯") : " "
            const numPrefix = i < 9 ? `${i + 1}. ` : "   "

            let selected = false
            let label = cleanText(c.label)
            if (c.kind === "bool") {
              selected = draft.boolValue === c.value
            } else if (c.kind === "option") {
              selected =
                q.kind === "multi"
                  ? draft.multiValues.includes(c.value)
                  : draft.singleValue === c.value
            } else {
              selected = draft.otherText.trim().length > 0
              label = selected
                ? `${label}: ${cleanText(draft.otherText.trim())}`
                : `${label} (type custom answer…)`
            }

            const marker = formatChoiceMarker(s, q.kind === "multi", selected)

            const prefix = `${pointer} ${marker} ${s.muted(numPrefix)}`
            const desc = c.kind !== "other" && c.description ? cleanText(c.description) : ""
            const mainText = c.kind === "other" && !selected ? s.muted(label) : s.optionName(label)
            const body = desc ? `${mainText}  ${s.optionDesc(desc)}` : mainText
            const line = fitAnsi(`${prefix}${body}`, width)
            rows.push(isActive ? s.optionActive(line) : line)
          }

          if (choices.length > cap) {
            rows.push(s.gutter(`  (${active + 1}/${choices.length})`))
          }
          return rows.join("\n")
        },
        { wrap: "none" }
      ),
    when: memo(() => !isConfirmOnly && !isSubmitStep() && isListQuestion(currentQuestion())),
  })

  // Optional focused option preview block (e.g. Claude option previews)
  const optionDetailNode = show({
    children: () =>
      box(
        {
          border: "rounded",
          borderStyle: "border",
          flexDirection: "column",
          padding: [0, 1],
          width: "fill",
        },
        text((ctx) => {
          const choices = currentChoices()
          const active = choices.at(activeCursor())
          if (active?.kind !== "option" || !active.preview) return ""
          return ctx.style.muted(active.preview)
        })
      ),
    when: memo(() => {
      if (isConfirmOnly || isSubmitStep() || editingOther.get()) return false
      const active = currentChoices().at(activeCursor())
      return active?.kind === "option" && Boolean(active.preview)
    }),
  })

  // Inline `Other` text input (fresh Input created per open inside `show`)
  const otherEditorNode = show({
    children: () => {
      const idx = step.get()
      const existing = drafts.get()[idx]?.otherText ?? ""
      const inp = input({
        maxHeight: 4,
        placeholder: memo(() => currentQuestion()?.otherDescription ?? "Type your custom answer…"),
        value: existing,
      }).withActions({
        "input.insertTab": {
          desc: "Next question",
          fn: () => {
            if (hasMultipleSteps) goToStep(step.get() + 1)
          },
          keys: ["tab"],
        },
        "input.submit": {
          desc: "Confirm custom answer",
          fn: () => commitOtherEditor(),
          keys: ["enter"],
        },
      })
      activeOtherInput = inp
      inp.on("mount", () => {
        if (editingOther.get()) inp.focus()
      })
      inp.on("unmount", () => {
        if (activeOtherInput === inp) activeOtherInput = undefined
      })
      return box(
        {
          border: "rounded",
          borderStyle: "accent",
          flexDirection: "row",
          gap: 1,
          padding: [0, 1],
          width: "fill",
        },
        text(({ style }) => style.primary("❯"), { flexShrink: 0, width: 1, wrap: "none" }),
        inp
      )
    },
    when: editingOther.get,
  })

  // Direct text/number input for plain string/number questions
  const isDirectInputStep = memo(() => {
    const q = currentQuestion()
    return !isConfirmOnly && !isSubmitStep() && (q?.kind === "text" || q?.kind === "number")
  })

  const directInputNode = show({
    children: () => {
      const idx = step.get()
      const initial = drafts.get()[idx]?.textValue ?? ""
      const inp = input({
        maxHeight: 5,
        placeholder: memo(() => {
          const q = currentQuestion()
          if (!q) return ""
          if (q.kind === "number") {
            const bounds = [
              q.min !== undefined ? `min ${q.min}` : "",
              q.max !== undefined ? `max ${q.max}` : "",
            ]
              .filter(Boolean)
              .join(", ")
            return bounds
              ? `Enter ${q.integer ? "integer" : "number"} (${bounds})…`
              : "Enter number…"
          }
          return "Type your answer…"
        }),
        value: initial,
      }).withActions({
        "input.insertTab": {
          desc: "Next question",
          fn: () => {
            if (hasMultipleSteps) goToStep(step.get() + 1)
          },
          keys: ["tab"],
        },
        "input.submit": {
          desc: "Confirm answer",
          fn: () => {
            syncDirectInputDraft()
            advanceOrSubmit()
          },
          keys: ["enter"],
        },
      })
      activeDirectInput = inp
      inp.on("mount", () => {
        if (isDirectInputStep()) inp.focus()
      })
      inp.on("unmount", () => {
        if (activeDirectInput === inp) activeDirectInput = undefined
      })
      return box(
        {
          border: "rounded",
          borderStyle: "accent",
          flexDirection: "row",
          gap: 1,
          padding: [0, 1],
          width: "fill",
        },
        text(({ style }) => style.primary("❯"), { flexShrink: 0, width: 1, wrap: "none" }),
        inp
      )
    },
    when: isDirectInputStep,
  })

  // Review & submit summary for multi-question flows
  const submitReviewNode = show({
    children: () =>
      text((ctx) => {
        const s = ctx.style
        const allDrafts = drafts.get()
        const rows = questions.map((q, i) => {
          const answer = formatDraftAnswer(q, allDrafts[i])
          const err = validateQuestionDraft(q, allDrafts[i])
          const num = s.muted(`${i + 1}.`)
          const prompt = s.bold(cleanText(q.header ?? q.prompt))
          const val = formatReviewValue(s, answer, err)
          return truncateAnsi(`  ${num} ${prompt}: ${val}`, Math.max(12, ctx.width))
        })
        return rows.join("\n")
      }),
    when: isSubmitStep,
  })

  // Confirm-only (empty schema or url mode) buttons
  const confirmOnlyNode = show({
    children: () =>
      text((ctx) => {
        const s = ctx.style
        const sel = confirmChoice.get()
        const yes = sel === 0 ? s.optionActive.bold(" ❯ Accept ") : s.muted("   Accept ")
        const no = sel === 1 ? s.optionActive.bold(" ❯ Decline ") : s.muted("   Decline ")
        return `${yes}   ${no}`
      }),
    when: isConfirmOnly,
  })

  // Validation error line
  const errorNode = show({
    children: () => text(({ style }) => style.error(`✗ ${errorMsg.get() ?? ""}`)),
    when: memo(() => Boolean(errorMsg.get())),
  })

  // Context-aware keyboard hint footer
  const footerNode = text(
    (ctx) => {
      const s = ctx.style
      const hints: string[] = []
      if (isConfirmOnly) {
        hints.push(
          renderHint(s, "←/→", "switch"),
          renderHint(s, "enter", "confirm"),
          renderHint(s, "esc", "cancel")
        )
      } else if (editingOther.get()) {
        hints.push(
          renderHint(s, "enter", "save"),
          renderHint(s, "esc", "back"),
          ...(hasMultipleSteps ? [renderHint(s, "tab", "next")] : [])
        )
      } else if (isSubmitStep()) {
        hints.push(
          renderHint(s, "enter", "submit"),
          renderHint(s, "←/→", "edit"),
          renderHint(s, "d", "skip"),
          renderHint(s, "esc", "cancel")
        )
      } else {
        const q = currentQuestion()
        if (q?.kind === "multi") {
          hints.push(
            renderHint(s, "↑/↓", "move"),
            renderHint(s, "space", "toggle"),
            renderHint(s, "enter", hasMultipleSteps ? "next" : "submit")
          )
        } else if (q && isListQuestion(q)) {
          const maxQuick = Math.min(9, currentChoices().length)
          hints.push(
            renderHint(s, "↑/↓", "move"),
            ...(maxQuick > 0 ? [renderHint(s, `1-${maxQuick}`, "pick")] : []),
            renderHint(s, "enter", hasMultipleSteps ? "next" : "select")
          )
        } else {
          hints.push(renderHint(s, "enter", hasMultipleSteps ? "next" : "submit"))
        }
        if (hasMultipleSteps) {
          hints.push(renderHint(s, "tab", "step"), renderHint(s, "^s", "submit"))
        }
        if (q && isListQuestion(q)) {
          hints.push(renderHint(s, "d", "skip"))
        }
        hints.push(renderHint(s, "esc", "cancel"))
      }
      return hints.join(s.delim(" • "))
    },
    { wrap: "word" }
  )

  const borderTitle = memo(() => {
    if (isConfirmOnly) return form.mode === "url" ? "open url" : "confirm"
    if (isSubmitStep()) return "submit"
    if (hasMultipleSteps) return `${step.get() + 1}/${questions.length}`
    return "question"
  })

  const node = overlay(
    {
      border: "rounded",
      borderStyle: "accent",
      borderTitle,
      borderTitleAlign: "right",
      borderTitleStyle: "accent",
      gap: 1,
      horizontalAnchor: "center",
      maxWidth: 92,
      padding: [0, 1],
      style: "overlay",
      verticalAnchor: "center",
      width: "84%",
      x: 0.5,
      y: 0.5,
    },
    box(
      { flexDirection: "column", gap: 0, width: "fill" },
      tabBarNode,
      show({ children: () => divider({ style: "border" }), when: hasMultipleSteps }),
      headingNode,
      descriptionNode
    ),
    optionsListNode,
    optionDetailNode,
    otherEditorNode,
    directInputNode,
    submitReviewNode,
    confirmOnlyNode,
    errorNode,
    box(
      { flexDirection: "column", gap: 0, width: "fill" },
      divider({ style: "border" }),
      footerNode
    )
  )

  overlayRef.node = node

  node.on("mount", () => {
    focusAppropriateControl()
  })

  node.on("unmount", () => {
    settle({ action: "cancel" }, false)
  })

  effect(() => {
    const _editing = editingOther.get()
    const _step = step.get()
    if (node.mounted) focusAppropriateControl()
    void _editing
    void _step
  })

  if (opts.signal) {
    if (opts.signal.aborted) {
      queueMicrotask(() => settle({ action: "cancel" }))
    } else {
      const onAbort = () => settle({ action: "cancel" })
      opts.signal.addEventListener("abort", onAbort, { once: true })
      node.once("unmount", () => opts.signal?.removeEventListener("abort", onAbort))
    }
  }

  // Printable-character shortcuts live in Phase 2 (`key` bubble) rather than
  // `withActions` so child `Input` widgets consume `j/k/h/l/d/y/n/1-9/space`
  // normally whenever the user is typing free-form text.
  node.on("key", ({ key }) => {
    if (editingOther.get()) return
    const q = currentQuestion()
    if (!isConfirmOnly && !isSubmitStep() && q && !isListQuestion(q)) return
    if (key.ctrl || key.alt || key.meta) return

    if (key.pattern === "space") {
      if (!isConfirmOnly && !isSubmitStep() && q && isListQuestion(q)) {
        activateChoice(activeCursor(), "space")
        key.stop()
      }
      return
    }

    const ch = key.text
    if (!ch || stringWidth(ch) !== 1) return

    if (ch === "j") {
      if (isConfirmOnly) confirmChoice.set((prev) => (prev === 0 ? 1 : 0))
      else if (!isSubmitStep() && isListQuestion(q)) setCursor(activeCursor() + 1)
      key.stop()
      return
    }
    if (ch === "k") {
      if (isConfirmOnly) confirmChoice.set((prev) => (prev === 0 ? 1 : 0))
      else if (!isSubmitStep() && isListQuestion(q)) setCursor(activeCursor() - 1)
      key.stop()
      return
    }
    if (ch === "h") {
      if (isConfirmOnly) confirmChoice.set((prev) => (prev === 0 ? 1 : 0))
      else if (hasMultipleSteps) goToStep(step.get() - 1)
      key.stop()
      return
    }
    if (ch === "l") {
      if (isConfirmOnly) confirmChoice.set((prev) => (prev === 0 ? 1 : 0))
      else if (hasMultipleSteps) goToStep(step.get() + 1)
      key.stop()
      return
    }

    if (ch >= "1" && ch <= "9") {
      const idx = Number(ch) - 1
      if (isSubmitStep()) {
        if (idx < questions.length) {
          goToStep(idx)
          key.stop()
        }
        return
      }
      if (!isConfirmOnly && q && isListQuestion(q) && idx < currentChoices().length) {
        activateChoice(idx, "quick")
        key.stop()
      }
      return
    }

    if (ch === "d" || ch === "D") {
      settle({ action: "decline" })
      key.stop()
      return
    }

    if (q?.kind === "boolean" && !isSubmitStep()) {
      if (ch === "y" || ch === "Y") {
        activateChoice(0, "quick")
        key.stop()
      } else if (ch === "n" || ch === "N") {
        activateChoice(1, "quick")
        key.stop()
      }
    }
  })

  return node
    .withActions({
      "elicitation.cancel": {
        desc: "Cancel question",
        fn: () => settle({ action: "cancel" }),
        keys: ["ctrl-c"],
      },
      "elicitation.confirm": {
        desc: "Confirm selection",
        fn: () => {
          if (isConfirmOnly || isSubmitStep()) {
            submitAll()
            return
          }
          const q = currentQuestion()
          if (q && isListQuestion(q)) {
            activateChoice(activeCursor(), "enter")
          }
        },
        keys: ["enter"],
      },
      "elicitation.down": {
        desc: "Next option",
        fn: () => {
          if (editingOther.get()) return
          if (isConfirmOnly) {
            confirmChoice.set((prev) => (prev === 0 ? 1 : 0))
            return
          }
          if (!isSubmitStep() && isListQuestion(currentQuestion())) {
            setCursor(activeCursor() + 1)
          }
        },
        keys: ["down", "ctrl-n"],
      },
      "elicitation.next-step": {
        desc: "Next question",
        fn: () => {
          if (isConfirmOnly) {
            confirmChoice.set((prev) => (prev === 0 ? 1 : 0))
            return
          }
          if (hasMultipleSteps) goToStep(step.get() + 1)
        },
        keys: ["right", "tab"],
      },
      "elicitation.prev-step": {
        desc: "Previous question",
        fn: () => {
          if (isConfirmOnly) {
            confirmChoice.set((prev) => (prev === 0 ? 1 : 0))
            return
          }
          if (hasMultipleSteps) goToStep(step.get() - 1)
        },
        keys: ["left", "shift-tab"],
      },
      "elicitation.submit": {
        desc: "Submit answers",
        fn: () => submitAll(),
        keys: ["ctrl-s"],
      },
      "elicitation.up": {
        desc: "Previous option",
        fn: () => {
          if (editingOther.get()) return
          if (isConfirmOnly) {
            confirmChoice.set((prev) => (prev === 0 ? 1 : 0))
            return
          }
          if (!isSubmitStep() && isListQuestion(currentQuestion())) {
            setCursor(activeCursor() - 1)
          }
        },
        keys: ["up", "ctrl-p"],
      },
      "overlay.close": {
        desc: "Close or leave text input",
        fn: () => {
          if (editingOther.get()) {
            cancelOtherEditor()
            return
          }
          settle({ action: "cancel" })
        },
        keys: ["esc"],
      },
    })
    .focus()
}
