import type { AcpAgentConfig } from "@zaly/config"
import type { AcpResolvedAgent } from "./types.ts"

import { execFileSync } from "node:child_process"
import { accessSync, constants, existsSync } from "node:fs"
import { createRequire } from "node:module"
import { homedir } from "node:os"
import { basename, delimiter, dirname, join } from "pathe"

const require = createRequire(import.meta.url)

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === "win32" ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

function findOnPath(binary: string, pathEnv = process.env.PATH): string | undefined {
  if (!pathEnv) return undefined
  const ext = process.platform === "win32" && !binary.endsWith(".exe") ? ".exe" : ""
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, `${binary}${ext}`)
    if (isExecutable(candidate)) return candidate
  }
  return undefined
}

/**
 * Resolve a Node.js binary suitable for running `@agentclientprotocol/claude-agent-acp`
 * even when launched from GUI environments whose PATH omits version-manager shims.
 */
export function resolveNodeBinary(env: NodeJS.ProcessEnv = process.env): string {
  if (!("bun" in process.versions) && /^node(?:\.exe)?$/i.test(basename(process.execPath))) {
    return process.execPath
  }
  const fromPath = findOnPath("node", env.PATH)
  if (fromPath) return fromPath
  const home = env.HOME ?? homedir()
  const fallbacks =
    process.platform === "darwin"
      ? [
          "/opt/homebrew/bin/node",
          "/usr/local/bin/node",
          join(home, ".local/share/mise/shims/node"),
          join(home, ".asdf/shims/node"),
          "/usr/bin/node",
        ]
      : [
          join(home, ".local/share/mise/shims/node"),
          join(home, ".asdf/shims/node"),
          "/usr/local/bin/node",
          "/usr/bin/node",
        ]
  for (const candidate of fallbacks) {
    if (isExecutable(candidate)) return candidate
  }
  return "node"
}

/**
 * Resolve the command to launch `@agentclientprotocol/claude-agent-acp`.
 * Prefers the bundled dependency (fast, zero network/npx overhead), then a
 * PATH-installed `claude-agent-acp` binary, then `npx -y`.
 */
export function resolveClaudeAcpCommand(env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    const pkgPath = require.resolve("@agentclientprotocol/claude-agent-acp/package.json")
    const entry = join(dirname(pkgPath), "dist/index.js")
    if (existsSync(entry)) {
      return [resolveNodeBinary(env), entry]
    }
  } catch {}
  const fromPath = findOnPath("claude-agent-acp", env.PATH)
  if (fromPath) return [fromPath]
  return ["npx", "-y", "@agentclientprotocol/claude-agent-acp"]
}

/**
 * Resolve extra environment variables for the built-in `claude` ACP agent.
 * Honors Omarchy's active subscription account (`omarchy-agent-account-home claude`)
 * when `CLAUDE_CONFIG_DIR` is not already explicitly set.
 */
export function resolveClaudeAcpEnv(
  env: NodeJS.ProcessEnv = process.env
): Record<string, string> | undefined {
  if (env.CLAUDE_CONFIG_DIR) return undefined
  const helper =
    findOnPath("omarchy-agent-account-home", env.PATH) ??
    (isExecutable("/usr/share/omarchy/bin/omarchy-agent-account-home")
      ? "/usr/share/omarchy/bin/omarchy-agent-account-home"
      : undefined)
  if (!helper) return undefined
  try {
    const home = execFileSync(helper, ["claude"], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    }).trim()
    if (home) return { CLAUDE_CONFIG_DIR: home }
  } catch {}
  return undefined
}

export const BUILTIN_ACP_AGENTS: Record<string, AcpAgentConfig> = {
  agy: {
    command: ["agy", "acp", "--stdio"],
    label: "agy",
  },
  claude: {
    command: resolveClaudeAcpCommand(),
    label: "claude",
  },
  opencode: {
    command: ["opencode", "acp"],
    label: "opencode",
  },
}

export function listAvailableAcpAgents(
  configured?: Record<string, AcpAgentConfig>
): { config: AcpAgentConfig; id: string; label: string }[] {
  const merged: Record<string, AcpAgentConfig> = {
    ...BUILTIN_ACP_AGENTS,
    ...configured,
  }
  const order = ["agy", "claude", "opencode"]
  const keys = [
    ...order.filter((k) => Object.hasOwn(merged, k)),
    ...Object.keys(merged)
      .filter((k) => !order.includes(k))
      .toSorted(),
  ]
  return keys.map((id) => {
    const config = merged[id]
    return {
      config,
      id,
      label: config.label ?? id,
    }
  })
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
  env?: NodeJS.ProcessEnv
}): AcpResolvedAgent | undefined {
  const { agent, agentCmd, configured, env } = opts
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

  const isCustom = configured !== undefined && Object.hasOwn(configured, key)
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
  let resolvedEnv = entry.env
  if (!isCustom && key === "claude") {
    const claudeEnv = resolveClaudeAcpEnv(env)
    if (claudeEnv) resolvedEnv = { ...claudeEnv, ...entry.env }
  }
  return {
    command: [...entry.command],
    env: resolvedEnv,
    id: key,
    label: entry.label ?? key,
  }
}
