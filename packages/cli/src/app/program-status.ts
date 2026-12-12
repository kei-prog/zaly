import type { AppState } from "../types.ts"

import { effect } from "@zaly/tui"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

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
const OSC_2 = "\x1b]2;"
const OSC_7501 = "\x1b]7501;"
const SAFE_TOKEN = /^[A-Za-z0-9._/-]+$/
const PLACEHOLDER_REX_WINDOW = /^(?:Window\s+[0-9a-f]{6,}|Shell)$/i
const MAX_TITLE_CHARS = 80
const MAX_TAB_TITLE_CHARS = 60
const MAX_MSG_CHARS = 140
const REX_CMD_TIMEOUT_MS = 3000

/** Returns false when the user explicitly disabled OSC 7501 reporting. */
export function isOsc7501Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.ZALY_OSC7501?.trim().toLowerCase()
  return raw !== "0" && raw !== "false" && raw !== "off"
}

/** Returns false when the user explicitly disabled automatic Rex tab naming. */
export function isRexTabTitleEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.ZALY_REX_TAB_TITLE?.trim().toLowerCase()
  return raw !== "0" && raw !== "false" && raw !== "off"
}

/**
 * Returns true when a Rex window label is still empty or a default placeholder
 * (`Window <hex>` from Rex/Omarex or `Shell` from rex-rune).
 */
export function isPlaceholderRexWindowLabel(label: string | undefined): boolean {
  const trimmed = label?.trim() ?? ""
  return trimmed.length === 0 || PLACEHOLDER_REX_WINDOW.test(trimmed)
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

/** Format an OSC 2 terminal window-title escape sequence. */
export function formatOsc2Title(title: string): string | undefined {
  const clean = previewStatusLine(title, MAX_TAB_TITLE_CHARS)
  if (!clean) return undefined
  return `${OSC_2}${clean}${ST}`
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

export type RexCommandRunner = (args: readonly string[]) => Promise<string | undefined>

export interface ProgramStatusOptions {
  app?: string
  env?: NodeJS.ProcessEnv
  getBlocked: () => BlockedStatus | undefined
  rexRunner?: RexCommandRunner
  state: AppState
  writer: ProgramStatusWriter
}

function defaultRexRunner(env: NodeJS.ProcessEnv): RexCommandRunner {
  return async (args) => {
    try {
      const { stdout } = await execFileAsync("rex", [...args], {
        env,
        timeout: REX_CMD_TIMEOUT_MS,
      })
      return stdout
    } catch {
      return undefined
    }
  }
}

/**
 * Subscribe to Zaly's reactive `AppState` and emit Rex/Ghostty OSC 7501
 * program-status reports (`working`, `blocked`, `done`, `error`, `idle`, `clear`),
 * plus automatic tab-title sync (OSC 2 and `rex window rename` for default tabs).
 */
export function attachProgramStatus(opts: ProgramStatusOptions): { dispose: () => void } {
  const env = opts.env ?? process.env
  const osc7501Enabled = isOsc7501Enabled(env)
  const rexTabEnabled = Boolean(env.REX_BLOCK) && isRexTabTitleEnabled(env)
  if (!osc7501Enabled && !rexTabEnabled) {
    return { dispose: () => {} }
  }

  const appName = opts.app ?? "zaly"
  const runRex = opts.rexRunner ?? defaultRexRunner(env)
  let hadWork = false
  let lastSeq = ""
  let lastTitle = ""
  let lastAutoRexLabel: string | undefined
  let rexQueue: Promise<void> = Promise.resolve()
  let emitted = false
  let disposed = false
  const isDisposed = () => disposed

  const emit = (report: Osc7501Report): void => {
    if (!osc7501Enabled) return
    const seq = formatOsc7501(report)
    if (seq === lastSeq) return
    lastSeq = seq
    emitted = true
    opts.writer.write(seq)
  }

  const syncTabTitle = (rawTitle: string | undefined): void => {
    const clean = previewStatusLine(rawTitle, MAX_TAB_TITLE_CHARS)
    if (!clean || clean === lastTitle) return
    lastTitle = clean
    if (osc7501Enabled) {
      const seq = formatOsc2Title(clean)
      if (seq) opts.writer.write(seq)
    }
    if (!rexTabEnabled) return
    const targetTitle = clean
    rexQueue = rexQueue
      .then(async () => {
        if (isDisposed()) return
        const inspected = await runRex(["window", "inspect", "--json"])
        if (!inspected || isDisposed()) return
        let currentLabel: string | undefined
        try {
          const parsed = JSON.parse(inspected) as { label?: unknown }
          if (typeof parsed.label === "string") currentLabel = parsed.label
        } catch {
          return
        }
        if (!isPlaceholderRexWindowLabel(currentLabel) && currentLabel !== lastAutoRexLabel) {
          return
        }
        const renamed = await runRex(["window", "rename", targetTitle])
        if (renamed !== undefined) {
          lastAutoRexLabel = targetTitle
        }
      })
      .catch(() => {})
  }

  const stopEffect = effect(() => {
    if (disposed) return

    const blocked = opts.getBlocked()
    const status = opts.state.status
    const loading = opts.state.loading
    const sessionTitle = opts.state.sessionTitle
    const btwPanel = opts.state.btwPanel
    const lastReplyText = opts.state.lastReplyText
    const lastError = opts.state.lastError

    let displayTitle = sessionTitle
    if (btwPanel) {
      displayTitle = sessionTitle ? `btw: ${sessionTitle}` : "Zaly btw"
    }
    syncTabTitle(displayTitle)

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
