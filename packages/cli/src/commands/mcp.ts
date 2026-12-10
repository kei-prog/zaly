// oxlint-disable sort-keys

import type { Cli } from "../cli.ts"

import { defineCommand } from "citty"

export function mcpCommand(cli: Cli) {
  return defineCommand({
    meta: {
      name: "mcp",
      description: "Manage Remote MCP (Streamable HTTP) servers configured in config.json",
    },
    args: {
      action: {
        type: "positional",
        description: "Sub-action: list (default), login <name>, logout <name>",
        required: false,
      },
      name: {
        type: "positional",
        description: "Configured MCP server name (for login / logout)",
        required: false,
      },
      json: {
        type: "boolean",
        description: "Output status as JSON (for list)",
        default: false,
      },
      connect: {
        type: "boolean",
        description: "Probe remote MCP servers when listing (default true)",
        default: true,
      },
    },
    run: ({ args }) =>
      cli.run(async () => {
        const ctx = cli.ctx
        const action = (args.action ?? "list").trim().toLowerCase()
        const serverName = args.name?.trim()

        if (action === "login") {
          if (!serverName) {
            throw new Error("Usage: `zaly mcp login <server-name>`")
          }
          const summary = await ctx.mcp.login(serverName, {
            notify: (msg) => {
              ctx.log(msg)
            },
          })
          if (summary.state === "connected") {
            ctx.log(
              `Connected to MCP **${summary.name}** (${summary.tools.length} ${summary.tools.length === 1 ? "tool" : "tools"}).`
            )
          } else {
            throw new Error(summary.error ?? `Failed to connect to MCP \`${summary.name}\``)
          }
          return
        }

        if (action === "logout") {
          if (!serverName) {
            throw new Error("Usage: `zaly mcp logout <server-name>`")
          }
          const removed = await ctx.mcp.logout(serverName)
          ctx.log(
            removed
              ? `Removed stored OAuth token for MCP **${serverName}**.`
              : `No stored OAuth token found for MCP **${serverName}**.`
          )
          return
        }

        if (action !== "list") {
          throw new Error(`Unknown mcp action \`${action}\`. Use: list, login <name>, logout <name>`)
        }

        const summaries = args.connect ? await ctx.mcp.connectAll() : ctx.mcp.list()
        if (args.json) {
          console.log(JSON.stringify(summaries, undefined, 2))
          return
        }
        if (summaries.length === 0) {
          ctx.log(
            "No Remote MCP servers configured. Add `mcpServers` entries to `~/.config/zaly/config.json`."
          )
          return
        }

        const rows = [
          "| Server | State | Tools | ACP Forward | URL |",
          "|-|-|-:|-|-|",
        ]
        for (const s of summaries) {
          const acpLabel = s.acp ? "yes (`acp: true`)" : "no (default)"
          rows.push(
            `| **${s.name}** | \`${s.state}\` | ${s.tools.length} | ${acpLabel} | \`${s.url}\` |`
          )
        }
        const notes = summaries
          .filter((s) => s.error)
          .map((s) => `- **${s.name}**: ${s.error}`)
        if (notes.length > 0) {
          rows.push("", ...notes)
        }
        ctx.log(rows.join("\n"))
      }),
  })
}
