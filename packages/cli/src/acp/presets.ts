import type { AcpAgentConfig } from "@zaly/config"
import type { AcpResolvedAgent } from "./types.ts"

import { basename } from "pathe"

export const BUILTIN_ACP_AGENTS: Record<string, AcpAgentConfig> = {
  agy: {
    command: ["agy", "acp", "--stdio"],
    label: "agy",
  },
  opencode: {
    command: ["opencode", "acp"],
    label: "opencode",
  },
}

/**
 * Split a CLI command string like `npx -y "@scope/pkg" --stdio` into argv tokens.
 * Supports single quotes, double quotes, and backslash escapes.
 */
export function splitCommand(input: string): string[] {
  const args: string[] = []
  let current = ""
  let quote: "'" | '"' | undefined
  let escaped = false
  let hasToken = false

  for (const ch of input) {
    if (escaped) {
      current += ch
      escaped = false
      hasToken = true
      continue
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = undefined
      else current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current)
        current = ""
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }

  if (escaped) current += "\\"
  if (quote) throw new Error(`Unterminated quote in --agent-cmd: ${input}`)
  if (hasToken) args.push(current)
  return args
}

export function resolveAcpAgent(opts: {
  agent?: string
  agentCmd?: string
  configured?: Record<string, AcpAgentConfig>
}): AcpResolvedAgent | undefined {
  const { agent, agentCmd, configured } = opts
  if (agentCmd?.trim()) {
    const command = splitCommand(agentCmd.trim())
    if (command.length === 0) throw new Error("`--agent-cmd` cannot be empty")
    const base = basename(command[0]).replace(/\.[^.]+$/, "")
    const explicit = agent?.trim() ?? ""
    const fallback = base.length > 0 ? base : "acp"
    const id = explicit.length > 0 ? explicit : fallback
    return { command, id, label: id }
  }

  const key = agent?.trim()
  if (!key) return undefined

  const merged: Record<string, AcpAgentConfig> = {
    ...BUILTIN_ACP_AGENTS,
    ...configured,
  }
  const entry = Object.hasOwn(merged, key) ? merged[key] : undefined
  if (!entry) {
    const available = Object.keys(merged).toSorted().join(", ")
    throw new Error(
      `Unknown ACP agent \`${key}\`. Available: ${available}. Configure custom agents under \`agents\` in config.json or pass \`--agent-cmd\`.`
    )
  }
  if (entry.command.length === 0) {
    throw new Error(`ACP agent \`${key}\` has an empty command`)
  }
  return {
    command: [...entry.command],
    env: entry.env,
    id: key,
    label: entry.label ?? key,
  }
}
