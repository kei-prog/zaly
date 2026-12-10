import type { Session } from "@zaly/agent/session"
import type { AcpBackend } from "../acp/backend.ts"
import type { Flags } from "../types.ts"
import type { CliContext } from "./ctx.ts"

import { existsSync } from "node:fs"
import { splitCommand } from "../acp/presets.ts"

export type ResumeHint = {
  command: string
  title?: string
}

export type ResumeHintSource = {
  acp?: Pick<AcpBackend, "agent" | "sessionId" | "sessionTitle" | "supportsLoadSession">
  agent?: {
    session: Pick<Session, "id" | "messages" | "path" | "started">
  }
  configuredAgent?: string
  flags?: Pick<Flags, "agentCmd">
}

const SAFE_SHELL_TOKEN_RE = /^[a-zA-Z0-9_./:@-]+$/

/** Quote a shell argument only when needed so copy-pasted resume commands stay clean. */
export function shellQuote(value: string): string {
  if (value.length > 0 && SAFE_SHELL_TOKEN_RE.test(value)) return value
  return `'${value.replaceAll("'", String.raw`'\''`)}'`
}

function normalizeConfiguredAgent(value?: string): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed || ["local", "none", "zaly"].includes(trimmed.toLowerCase())) {
    return undefined
  }
  return trimmed
}

function matchesAgentCmd(command: readonly string[], rawAgentCmd?: string): boolean {
  const trimmed = rawAgentCmd?.trim()
  if (!trimmed) return false
  try {
    const parsed = splitCommand(trimmed)
    return parsed.length === command.length && parsed.every((part, idx) => part === command[idx])
  } catch {
    return false
  }
}

/**
 * Build a copy-pasteable `zaly ... --session <id>` command for the current
 * interactive session, returning `undefined` when the session cannot be resumed.
 */
export function buildResumeHint(source: ResumeHintSource): ResumeHint | undefined {
  const configuredAgent = normalizeConfiguredAgent(source.configuredAgent)

  if (source.acp) {
    const acp = source.acp
    const sessionId = acp.sessionId.trim()
    if (!sessionId || !acp.supportsLoadSession) return undefined

    const parts = ["zaly"]
    const rawAgentCmd = source.flags?.agentCmd?.trim()
    if (rawAgentCmd && matchesAgentCmd(acp.agent.command, rawAgentCmd)) {
      parts.push("--agent-cmd", shellQuote(rawAgentCmd))
    } else if (acp.agent.id !== configuredAgent) {
      parts.push("--agent", shellQuote(acp.agent.id))
    }
    parts.push("--session", shellQuote(sessionId))

    const rawTitle = acp.sessionTitle?.trim()
    const title = rawTitle && rawTitle.length > 0 ? rawTitle : undefined
    return {
      command: parts.join(" "),
      ...(title ? { title } : {}),
    }
  }

  if (source.agent) {
    const session = source.agent.session
    const sessionId = session.id.trim()
    const path = session.path
    if (!sessionId || !path) return undefined
    const persisted = session.started || session.messages.length > 0 || existsSync(path)
    if (!persisted) return undefined

    const parts = ["zaly"]
    if (configuredAgent !== undefined) {
      parts.push("--local")
    }
    parts.push("--session", shellQuote(sessionId))
    return { command: parts.join(" ") }
  }

  return undefined
}

/**
 * Capture the resume hint from a live `CliContext` before cleanup disposes
 * the active ACP backend or local agent.
 */
export function captureResumeHint(ctx: CliContext): ResumeHint | undefined {
  let configuredAgent: string | undefined
  try {
    configuredAgent = ctx.$.agent
  } catch {
    configuredAgent = undefined
  }
  return buildResumeHint({
    acp: ctx.acp,
    agent: ctx.$agent,
    configuredAgent,
    flags: ctx.flags,
  })
}

/**
 * Format the exit resume hint with the command on its own line so triple-click
 * copies the exact command cleanly.
 */
export function formatResumeHint(hint: ResumeHint): string {
  const titleSuffix = hint.title ? ` (${hint.title})` : ""
  return `\nResume this session${titleSuffix} with:\n${hint.command}\n`
}
