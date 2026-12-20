import type { Agent, PermissionPresetName, PromptCollection, ToolCollection } from "@zaly/agent"
import type { Session } from "@zaly/agent/session"
import type { AuthManager, ModelCollection, ReasoningEffort } from "@zaly/ai"
import type { ResolvedConfig } from "@zaly/config"
import type { AgentState as PluginAgentState, AppState as PluginAppState } from "@zaly/plugin"
import type { McpManager } from "@zaly/ai/mcp"
import type { Plugin } from "@zaly/plugin/host"
import type { Simplify } from "@zaly/shared"
import type { ThemeCollection } from "@zaly/tui/themes"
import type { CamelCase } from "scule"
import type { mainCommand } from "./cli.ts"
import type { CliReporter } from "./core/reporter.ts"

export type PlanEntryStatus = "completed" | "failed" | "in_progress" | "pending" | "skipped"

export type PlanEntry = {
  content: string
  priority?: "high" | "low" | "medium"
  status: PlanEntryStatus
}

export type AgentState = PluginAgentState & {
  /** Last error message reported by the agent or app. */
  lastError?: string
  /** Last assistant reply text for status summaries. */
  lastReplyText?: string
  /** Latest structured progress steps reported by the agent (e.g. ACP `plan` / `update_steps`). */
  plan?: readonly PlanEntry[]
  /** Current session title reported by the agent, when available. */
  sessionTitle?: string
}

export type AppState = PluginAppState &
  Omit<AgentState, keyof PluginAgentState> & {
    /** Open multi-turn side branches (`/btw`), omitted when none exist. */
    btwBranches?: { count: number; running: number }
    /** Set when this Zaly window was launched as an external `/btw` side panel. */
    btwPanel?: { forked: boolean }
    footer: ResolvedConfig["ui"]["footer"]
    header: ResolvedConfig["ui"]["header"]
  }

export type CliEvents = {
  exit: { code: number }
  plugins: { plugins: Plugin[] }
  "mcp-change": Record<never, never>
  agent: { agent: Agent }
}

export type CliArgs = CmdArgs<typeof mainCommand>
export type CliArgsRaw = CmdRawArgs<typeof mainCommand>

export type Flags = Simplify<
  Partial<Omit<CliArgs, "tools">> & {
    tools?: string[]
  }
>

export type CliSlots = {
  themes: ThemeCollection
  console: CliReporter
  session: Session
  dotenv: string[]
  mcp: McpManager
  tools: ToolCollection
  models: ModelCollection
  prompts: PromptCollection
  auth: AuthManager
}

export type CmdRawArgs<C> = C extends (...args: any) => { setup?: (ctx: infer Ctx) => any }
  ? Ctx extends { args: infer A }
    ? A
    : never
  : never

export type CmdArgs<C> = {
  [
    K in keyof CmdRawArgs<C> as string extends K
      ? never // drop index signature
      : K extends `no-${infer Rest}`
        ? Rest extends ""
          ? never
          : CamelCase<Rest & string> // drop `no-` prefix
        : K extends "_"
          ? K // keep positional bucket as-is
          : K extends `${string}${infer Rest}` // drop single-char keys (aliases)
            ? Rest extends ""
              ? never
              : CamelCase<K & string>
            : never
  ]: CmdRawArgs<C>[K]
}

export const REASONING_EFFORTS: ReasoningEffort[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]

export const PERMISSION_PRESETS: PermissionPresetName[] = [
  "strict",
  "readonly",
  "permissive",
  "yolo",
]

export const VERSION = typeof __VERSION__ === "string" ? __VERSION__ : "dev"
