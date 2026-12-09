import type { AppState } from "../types.ts"

import { effect } from "@zaly/tui"

export type Osc7501State = "blocked" | "clear" | "done" | "error" | "idle" | "working"
export type Osc7501BlockedKind = "auth" | "permission" | "question"

export type Osc7501Report = {
  app?: string
  id?: string
  kind?: Osc7501BlockedKind
  msg?: string
  progress?: number
  state: Osc7501State
  title?: string
}

export type BlockedStatus = {
  kind: Osc7501BlockedKind
  msg?: string
}

const ST = "\x1b\\"
const OSC_7501 = "\x1b]7501;"
const SAFE_TOKEN = /^[A-Za-z0-9._/-]+$/
const MAX_TITLE_CHARS = 80
const MAX_MSG_CHARS = 140

/** Returns false when the user explicitly disabled OSC 7501 reporting. */
export function isOsc7501Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.ZALY_OSC7501?.trim().toLowerCase()
  return raw !== "0" && raw !== "false" && raw !== "off"
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** Collapse text into a single sanitized preview line (first non-empty line, trimmed). */
export function previewStatusLine(
  raw: string | undefined,
  maxChars = MAX_MSG_CHARS
): string | undefined {
  if (!raw) return undefined
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/[\x00-\x1f\x7f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
    )
    .find((line) => line.length > 0)
  if (!firstLine) return undefined
  const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(firstLine), (s) => s.segment)
  if (graphemes.length <= maxChars) return firstLine
  return `${graphemes.slice(0, Math.max(1, maxChars - 1)).join("")}…`
}

function encodeBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64")
}

/** Format an OSC 7501 program-status escape sequence (`title` and `msg` base64-encoded UTF-8). */
export function formatOsc7501(report: Osc7501Report): string {
  if (report.state === "clear") {
    return `${OSC_7501}state=clear${ST}`
  }

  const parts: string[] = [`state=${report.state}`]
  if (report.state === "blocked" && report.kind) {
    parts.push(`kind=${report.kind}`)
  }
  if (
    report.state === "working" &&
    typeof report.progress === "number" &&
    Number.isFinite(report.progress)
  ) {
    const pct = Math.max(0, Math.min(100, Math.round(report.progress)))
    parts.push(`progress=${pct}`)
  }
  if (report.id && SAFE_TOKEN.test(report.id)) {
    parts.push(`id=${report.id}`)
  }
  if (report.app && SAFE_TOKEN.test(report.app)) {
    parts.push(`app=${report.app}`)
  }
  const title = previewStatusLine(report.title, MAX_TITLE_CHARS)
  if (title) {
    parts.push(`title=${encodeBase64(title)}`)
  }
  const msg = previewStatusLine(report.msg, MAX_MSG_CHARS)
  if (msg) {
    parts.push(`msg=${encodeBase64(msg)}`)
  }
  return `${OSC_7501}${parts.join(":")}${ST}`
}

export interface ProgramStatusWriter {
  write: (seq: string) => void
}

export interface ProgramStatusOptions {
  app?: string
  env?: NodeJS.ProcessEnv
  getBlocked: () => BlockedStatus | undefined
  state: AppState
  writer: ProgramStatusWriter
}

/**
 * Subscribe to Zaly's reactive `AppState` and emit Rex/Ghostty OSC 7501
 * program-status reports (`working`, `blocked`, `done`, `error`, `idle`, `clear`).
 */
export function attachProgramStatus(opts: ProgramStatusOptions): { dispose: () => void } {
  if (!isOsc7501Enabled(opts.env)) {
    return { dispose: () => {} }
  }

  const appName = opts.app ?? "zaly"
  let hadWork = false
  let lastSeq = ""
  let emitted = false
  let disposed = false

  const emit = (report: Osc7501Report): void => {
    const seq = formatOsc7501(report)
    if (seq === lastSeq) return
    lastSeq = seq
    emitted = true
    opts.writer.write(seq)
  }

  const stopEffect = effect(() => {
    if (disposed) return

    const blocked = opts.getBlocked()
    const status = opts.state.status
    const loading = opts.state.loading
    const sessionTitle = opts.state.sessionTitle
    const lastReplyText = opts.state.lastReplyText
    const lastError = opts.state.lastError

    if (blocked) {
      emit({
        app: appName,
        kind: blocked.kind,
        msg: blocked.msg,
        state: "blocked",
      })
      return
    }

    if (status === "loading") {
      emit({
        app: appName,
        state: "idle",
      })
      return
    }

    if (loading) {
      hadWork = true
      emit({
        app: appName,
        msg: sessionTitle,
        state: "working",
      })
      return
    }

    if (status === "error") {
      hadWork = false
      emit({
        app: appName,
        msg: lastError,
        state: "error",
      })
      return
    }

    if (status === "paused") {
      hadWork = false
      emit({
        app: appName,
        state: "idle",
      })
      return
    }

    if (hadWork) {
      emit({
        app: appName,
        msg: lastReplyText ?? sessionTitle,
        state: "done",
      })
      return
    }

    emit({
      app: appName,
      state: "idle",
    })
  })

  return {
    dispose: () => {
      if (disposed) return
      disposed = true
      stopEffect()
      if (emitted) {
        emit({ state: "clear" })
      }
    },
  }
}
