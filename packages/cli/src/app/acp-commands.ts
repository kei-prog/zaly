import type { ActionSpec } from "@zaly/tui"
import type { AcpBackend } from "../acp/backend.ts"
import type { AcpAvailableCommand } from "../acp/types.ts"
import type { App } from "./app.ts"

import { defineAction } from "@zaly/tui"

const ACP_COMMANDS_SOURCE = "acp-commands"

function formatAcpCommandDesc(cmd: AcpAvailableCommand, agentLabel: string): string {
  const base = (cmd.description ?? "").replace(/\s+/g, " ").trim()
  const hint = cmd.input?.hint?.replace(/\s+/g, " ").trim()
  const detail = [base, hint ? `(${hint})` : ""].filter(Boolean).join(" ")
  return detail || `Run /${cmd.name} on ${agentLabel}`
}

/**
 * Register every slash command advertised by the connected ACP agent
 * (`available_commands_update`) as a first-class Zaly slash action so it
 * appears in `/` autocomplete and dispatches directly to the ACP session.
 *
 * Existing non-ACP Zaly built-in actions (such as `/compact`, `/help`, `/model`)
 * keep their primary `/name` slot; any colliding ACP command (other than
 * `/compact`, which already forwards to ACP) is exposed under `/<agent>:<name>`.
 */
export function syncAcpCommands(app: App, acp: AcpBackend): void {
  app.actions.delete({ source: ACP_COMMANDS_SOURCE })

  const registered: ActionSpec[] = []
  const seenCmds = new Set<string>()
  const agentPrefix = acp.agent.id.replace(/[^a-zA-Z0-9_-]/g, "") || "acp"

  for (const raw of acp.availableCommands) {
    const name = raw.name.replace(/^\//, "").trim()
    if (!name || !/^[a-zA-Z0-9_:-]+$/.test(name)) continue

    const collision = app.actions.find({ cmd: name })
    if (collision) {
      // Built-in `/compact` already forwards directly to ACP with args.
      if (name === "compact") continue
      const namespaced = `${agentPrefix}:${name}`
      if (seenCmds.has(namespaced) || app.actions.find({ cmd: namespaced })) continue
      seenCmds.add(namespaced)
      registered.push(buildAcpCommandAction(acp, raw, name, namespaced))
      continue
    }

    if (seenCmds.has(name)) continue
    seenCmds.add(name)
    registered.push(buildAcpCommandAction(acp, raw, name, name))
  }

  if (registered.length > 0) {
    app.actions.register(registered, { default: false })
  }
}

function buildAcpCommandAction(
  acp: AcpBackend,
  raw: AcpAvailableCommand,
  acpCommandName: string,
  slashCmd: string
): ActionSpec {
  return defineAction({
    cmd: slashCmd,
    desc: formatAcpCommandDesc(raw, acp.agent.label),
    fn: ({ rawArgs }) => {
      const trimmed = rawArgs?.trim()
      const content = trimmed ? `/${acpCommandName} ${trimmed}` : `/${acpCommandName}`
      acp.send({ content, role: "user" })
      void acp.waitIdle()
    },
    id: `acp.command.${slashCmd}`,
    source: ACP_COMMANDS_SOURCE,
  })
}

/**
 * Bind `syncAcpCommands` to an `AcpBackend` so initial and subsequent
 * `available_commands_update` notifications stay synchronized with `app.actions`.
 */
export function attachAcpCommands(app: App, acp: AcpBackend): () => void {
  const sync = () => syncAcpCommands(app, acp)
  acp.on("commands", sync)
  sync()
  return () => {
    acp.off("commands", sync)
    app.actions.delete({ source: ACP_COMMANDS_SOURCE })
  }
}
