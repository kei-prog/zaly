import type { Agent } from "@zaly/agent"
import type { Session } from "@zaly/agent/session"
import type { Message } from "@zaly/ai"
import type { Logger } from "@zaly/shared/logger"
import type { AppState } from "../types.ts"

import { previewStatusLine } from "./program-status.ts"

export const LOCAL_SESSION_TITLE_STATE_KIND = "session-title"

const TITLE_MAX_CHARS = 48
const FALLBACK_TITLE_MAX_CHARS = 40
const PROMPT_INPUT_MAX_CHARS = 1200
const TITLE_MAX_OUTPUT_TOKENS = 256
const DEFAULT_TITLE_TIMEOUT_MS = 15_000

const TITLE_SYSTEM_PROMPT = [
  "Generate a concise thread title summarizing the user's request.",
  "Reply with only the title on a single line — no quotes, markdown, prefixes, or trailing punctuation.",
  "Match the user's language (Japanese: ~6-18 chars, English: 3-6 words).",
].join("\n")

const TITLE_PREFIX_RE = /^(?:(?:thread|session)\s+title|title|タイトル|スレッド名)\s*[:：]\s*/i
const LEADING_MD_RE = /^(?:#{1,6}\s+|>\s*|[-*•・]\s+)/
const SURROUNDING_QUOTES: readonly [string, string][] = [
  ['"', '"'],
  ["'", "'"],
  ["`", "`"],
  ["「", "」"],
  ["『", "』"],
  ["“", "”"],
]

/** Returns false when the user explicitly disabled automatic local session titles. */
export function isLocalSessionTitleEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.ZALY_LOCAL_TITLE?.trim().toLowerCase()
  return raw !== "0" && raw !== "false" && raw !== "off"
}

function stripSurroundingQuotes(text: string): string {
  let out = text.trim()
  for (;;) {
    let changed = false
    for (const [open, close] of SURROUNDING_QUOTES) {
      if (out.length > open.length + close.length && out.startsWith(open) && out.endsWith(close)) {
        out = out.slice(open.length, -close.length).trim()
        changed = true
      }
    }
    if (!changed) break
  }
  return out
}

/** Clean and bound a generated or stored session title to a single readable line. */
export function normalizeLocalSessionTitle(
  raw: string | undefined,
  maxChars = TITLE_MAX_CHARS
): string | undefined {
  if (!raw) return undefined
  const firstLine = previewStatusLine(raw, maxChars * 3)
  if (!firstLine) return undefined
  let cleaned = firstLine
    .replace(TITLE_PREFIX_RE, "")
    .replace(LEADING_MD_RE, "")
    .replace(/[*_`~]+/g, "")
    .trim()
  cleaned = stripSurroundingQuotes(cleaned)
    .replace(LEADING_MD_RE, "")
    .replace(/[。.!！?？]+$/, "")
    .trim()
  if (!cleaned) return undefined
  return previewStatusLine(cleaned, maxChars)
}

/** Extract plain user text from a visible user message. */
export function extractUserMessageText(message: Message): string | undefined {
  if (message.role !== "user" || message.meta?.visible === false) return undefined
  const raw =
    typeof message.content === "string"
      ? message.content
      : message.content
          .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
          .map((part) => part.text)
          .join("\n")
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Build a fallback single-line title directly from the first user prompt when LLM naming fails. */
export function deriveFallbackSessionTitle(prompt: string | undefined): string | undefined {
  if (!prompt) return undefined
  let inFence = false
  for (const rawLine of prompt.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (trimmed.startsWith("```")) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (/^[-*_]{3,}$/.test(trimmed)) continue
    const candidate = normalizeLocalSessionTitle(trimmed, FALLBACK_TITLE_MAX_CHARS)
    if (candidate) return candidate
  }
  return normalizeLocalSessionTitle(prompt, FALLBACK_TITLE_MAX_CHARS)
}

/** Read a previously persisted local session title from session state, if any. */
export function readSessionTitle(session: Pick<Session, "getState">): string | undefined {
  const data = session.getState(LOCAL_SESSION_TITLE_STATE_KIND)
  const raw = typeof data?.title === "string" ? data.title : undefined
  return normalizeLocalSessionTitle(raw)
}

function firstUserPrompt(session: Pick<Session, "messages">): string | undefined {
  for (const message of session.messages) {
    const text = extractUserMessageText(message)
    if (text) return text
  }
  return undefined
}

function extractAssistantText(message: Message): string {
  if (typeof message.content === "string") return message.content
  return message.content
    .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n")
}

export type LocalTitleGeneratorInput = {
  model: NonNullable<Agent["model"]>
  prompt: string
  signal: AbortSignal
}

export type LocalTitleGenerator = (input: LocalTitleGeneratorInput) => Promise<string | undefined>

/** Ask the active local model for a short thread title without touching the main conversation. */
export async function generateLocalSessionTitle({
  model,
  prompt,
  signal,
}: LocalTitleGeneratorInput): Promise<string | undefined> {
  const input = prompt.trim().slice(0, PROMPT_INPUT_MAX_CHARS)
  if (!input) return undefined
  const reply = await model.stream(
    {
      messages: [{ content: input, role: "user" }],
      prompt: [TITLE_SYSTEM_PROMPT],
    },
    {
      caching: false,
      maxTokens: TITLE_MAX_OUTPUT_TOKENS,
      reasoning: "off",
      signal,
    }
  )
  return normalizeLocalSessionTitle(extractAssistantText(reply))
}

export interface LocalSessionTitleOptions {
  agent: Agent
  env?: NodeJS.ProcessEnv
  generateTitle?: LocalTitleGenerator
  logger?: Logger
  skip?: boolean
  state: AppState
  timeoutMs?: number
}

/**
 * Automatically populate and persist `state.sessionTitle` for built-in (`--local`)
 * Zaly sessions, mirroring ACP agents so OSC 2 and Rex tab titles update smoothly.
 */
export function attachLocalSessionTitle(opts: LocalSessionTitleOptions): { dispose: () => void } {
  if (opts.skip || !isLocalSessionTitleEnabled(opts.env)) {
    return { dispose: () => {} }
  }

  const generateTitle = opts.generateTitle ?? generateLocalSessionTitle
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TITLE_TIMEOUT_MS
  const rootAc = new AbortController()
  let sessionAc: AbortController | undefined
  let currentSession: Session | undefined
  let lastSyncedHead: string | undefined
  let generation = 0
  let disposed = false
  const isDisposed = () => disposed

  const applyTitle = (
    session: Session,
    title: string,
    gen: number,
    isCancelled?: () => boolean
  ): void => {
    if (isDisposed() || gen !== generation || isCancelled?.() || opts.agent.session !== session) {
      return
    }
    if (readSessionTitle(session)) return
    opts.state.sessionTitle = title
    void session
      .setState(LOCAL_SESSION_TITLE_STATE_KIND, { title })
      .catch((error) => opts.logger?.debug("Failed to persist local session title:", error))
  }

  const bindSession = (session: Session): void => {
    if (isDisposed()) return
    sessionAc?.abort()
    sessionAc = new AbortController()
    currentSession = session
    const gen = ++generation
    const signal = sessionAc.signal
    let cancelActive: (() => void) | undefined
    let triggered = false

    const cancelActiveRequest = (): void => {
      cancelActive?.()
      cancelActive = undefined
    }

    const triggerGeneration = (promptText: string): void => {
      if (isDisposed() || gen !== generation || triggered || readSessionTitle(session)) return
      triggered = true

      const fallback = deriveFallbackSessionTitle(promptText)
      const model = opts.agent.model
      if (!model) {
        if (fallback) applyTitle(session, fallback, gen)
        return
      }

      cancelActiveRequest()
      const reqAc = new AbortController()
      let cancelled = false
      const isCancelled = () => cancelled
      const cancel = () => {
        cancelled = true
        reqAc.abort()
      }
      cancelActive = cancel
      if (signal.aborted) {
        cancel()
        return
      }
      signal.addEventListener("abort", cancel, { once: true })
      const timer = timeoutMs > 0 ? setTimeout(() => reqAc.abort(), timeoutMs) : undefined

      void (async () => {
        let generated: string | undefined
        try {
          const raw = await generateTitle({ model, prompt: promptText, signal: reqAc.signal })
          generated = normalizeLocalSessionTitle(raw)
        } catch (error) {
          if (!isDisposed() && gen === generation && !isCancelled()) {
            opts.logger?.debug("Local session title generation failed:", error)
          }
        } finally {
          if (timer !== undefined) clearTimeout(timer)
          signal.removeEventListener("abort", cancel)
          if (cancelActive === cancel) cancelActive = undefined
        }
        const title = generated ?? fallback
        if (title) applyTitle(session, title, gen, isCancelled)
      })()
    }

    const syncFromSession = (): void => {
      if (isDisposed() || gen !== generation || opts.agent.session !== session) return
      lastSyncedHead = session.head
      cancelActiveRequest()
      const saved = readSessionTitle(session)
      if (saved) {
        triggered = true
        opts.state.sessionTitle = saved
        return
      }
      triggered = false
      opts.state.sessionTitle = undefined
      const existingPrompt = firstUserPrompt(session)
      if (existingPrompt) {
        triggerGeneration(existingPrompt)
      }
    }

    syncFromSession()

    session.on(
      "node",
      ({ node }) => {
        if (isDisposed() || gen !== generation || opts.agent.session !== session) return
        lastSyncedHead = session.head
        if (node.type === "state" && node.kind === LOCAL_SESSION_TITLE_STATE_KIND) {
          const saved = readSessionTitle(session)
          if (saved) {
            triggered = true
            opts.state.sessionTitle = saved
          }
          return
        }
        if (node.type !== "message") return
        const text = extractUserMessageText(node.message)
        if (text) triggerGeneration(text)
      },
      { signal }
    )

    session.on(
      "navigate",
      () => {
        syncFromSession()
      },
      { signal }
    )
  }

  opts.agent.ctx.on(
    "session",
    ({ session }) => {
      if (session === currentSession && session.head === lastSyncedHead) return
      bindSession(session)
    },
    { signal: rootAc.signal }
  )

  bindSession(opts.agent.session)

  return {
    dispose: () => {
      if (disposed) return
      disposed = true
      generation++
      sessionAc?.abort()
      sessionAc = undefined
      rootAc.abort()
    },
  }
}
