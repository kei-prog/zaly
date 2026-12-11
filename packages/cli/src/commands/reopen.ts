// oxlint-disable sort-keys

import type { Cli } from "../cli.ts"
import type { ClosedSessionEntry } from "../core/closed-sessions.ts"

import { defineCommand } from "citty"
import { createInterface } from "node:readline/promises"
import {
  buildReopenArgs,
  buildReopenCommand,
  buildReopenFlags,
  consumeClosedSession,
  formatClosedSessionLine,
  listDetachedRexPids,
  listReopenableSessions,
  queryPlacedRexBlocks,
  resolveReopenCwd,
  terminateDetachedRexPids,
} from "../core/closed-sessions.ts"
import { CliContext } from "../core/ctx.ts"
import { createTimings } from "../core/timings.ts"

type ReopenArgs = {
  consume?: boolean
  dryRun?: boolean
  index?: string
  json?: boolean
  list?: boolean
}

export function reopenCommand(cli: Cli) {
  return defineCommand({
    meta: {
      name: "reopen",
      description:
        "Reopen the most recently closed or killed Zaly session (like Ctrl+Shift+T for tabs)",
    },
    args: {
      list: {
        alias: ["l"],
        default: false,
        description: "List recently closed sessions (interactive picker in a TTY)",
        type: "boolean",
      },
      index: {
        alias: ["i"],
        description: "1-based index from the closed sessions list (default: 1 = most recent)",
        type: "string",
      },
      json: {
        default: false,
        description: "Output target session metadata and reopen argv as JSON without launching",
        type: "boolean",
      },
      consume: {
        default: false,
        description: "Mark the selected session as reopened when used with --json or --dry-run",
        type: "boolean",
      },
      "dry-run": {
        default: false,
        description: "Print the resolved reopen command without launching Zaly",
        type: "boolean",
      },
    },
    run: ({ args }) =>
      cli.run(() =>
        runReopen({
          consume: args.consume,
          dryRun: args["dry-run"],
          index: args.index,
          json: args.json,
          list: args.list,
        })
      ),
  })
}

async function pickInteractive(
  entries: readonly ClosedSessionEntry[]
): Promise<ClosedSessionEntry | undefined> {
  const visible = entries.slice(0, 20)
  process.stdout.write("\nRecently closed Zaly sessions:\n")
  for (let i = 0; i < visible.length; i += 1) {
    process.stdout.write(`  ${formatClosedSessionLine(visible[i]!, i + 1)}\n`)
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await rl.question("\nReopen number [1] (q to cancel): ")
    const raw = answer.trim()
    if (!raw) return visible[0]
    if (/^(?:q|quit|exit)$/i.test(raw)) return undefined
    const num = Number.parseInt(raw, 10)
    if (!Number.isInteger(num) || num < 1 || num > visible.length) {
      throw new Error(`Invalid selection \`${raw}\`. Choose 1–${visible.length}.`)
    }
    return visible[num - 1]
  } finally {
    rl.close()
  }
}

function serializePayload(entry: ClosedSessionEntry) {
  const cwd = resolveReopenCwd(entry.cwd)
  const args = buildReopenArgs(entry)
  return {
    args,
    command: buildReopenCommand(entry),
    cwd,
    entry,
  }
}

async function runReopen(args: ReopenArgs): Promise<void> {
  let rexQueried = false
  let placedRexBlocks: ReadonlySet<string> | undefined
  const storeOpts = {
    getPlacedRexBlocks: () => {
      if (!rexQueried) {
        rexQueried = true
        placedRexBlocks = queryPlacedRexBlocks()
      }
      return placedRexBlocks
    },
  }

  const entries = listReopenableSessions(storeOpts)
  if (entries.length === 0) {
    if (args.json) {
      process.stdout.write(args.list ? "[]\n" : "null\n")
      return
    }
    process.stderr.write("No recently closed Zaly sessions found.\n")
    process.exitCode = 1
    return
  }

  if (args.list && (args.json || args.dryRun || !process.stdin.isTTY || !process.stdout.isTTY)) {
    if (args.json) {
      process.stdout.write(`${JSON.stringify(entries.map(serializePayload), undefined, 2)}\n`)
      return
    }
    const output = entries.map((entry, i) => formatClosedSessionLine(entry, i + 1)).join("\n")
    process.stdout.write(`${output}\n`)
    return
  }

  let selected: ClosedSessionEntry | undefined
  if (args.list) {
    selected = await pickInteractive(entries)
    if (!selected) return
  } else {
    const rawIdx = args.index?.trim()
    const idx = rawIdx ? Number.parseInt(rawIdx, 10) : 1
    if (!Number.isInteger(idx) || idx < 1 || idx > entries.length) {
      throw new Error(`Invalid --index \`${rawIdx ?? ""}\`. Available: 1–${entries.length}.`)
    }
    selected = entries[idx - 1]!
  }

  if (args.json) {
    if (args.consume) consumeClosedSession(selected.sessionId, storeOpts)
    process.stdout.write(`${JSON.stringify(serializePayload(selected), undefined, 2)}\n`)
    return
  }

  if (args.dryRun) {
    if (args.consume) consumeClosedSession(selected.sessionId, storeOpts)
    process.stdout.write(`${buildReopenCommand(selected, process.cwd())}\n`)
    return
  }

  const detachedPids = listDetachedRexPids(selected.sessionId, storeOpts)
  if (detachedPids.length > 0) {
    await terminateDetachedRexPids(detachedPids)
  }
  consumeClosedSession(selected.sessionId, storeOpts)
  const targetCwd = resolveReopenCwd(selected.cwd)
  process.chdir(targetCwd)

  const flags = buildReopenFlags(selected)
  const nextCtx = new CliContext(flags, createTimings({ parallel: true }))
  try {
    await nextCtx.loadConfig()
    const { run } = await import("./tui.ts")
    await run(nextCtx)
  } finally {
    await nextCtx.cleanup()
  }
}
