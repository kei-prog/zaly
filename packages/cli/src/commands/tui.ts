import type { CliContext } from "../core/ctx.ts"

import { App } from "../app/app.ts"
import { captureClosedSession, recordClosedSession } from "../core/closed-sessions.ts"
import { captureResumeHint, formatResumeHint } from "../core/resume-hint.ts"

/** Default handler when no subcommand is given — launches the
 *  long-lived TUI session. Lazy-imported by `Cli.tui()` so other
 *  subcommands (`zaly models`, `zaly session list`) don't pay the
 *  agent + renderer import cost. */
export async function run(ctx: CliContext): Promise<void> {
  try {
    await App.run(ctx)
  } finally {
    const closed = captureClosedSession(ctx)
    if (closed) recordClosedSession(closed)
    const hint = captureResumeHint(ctx)
    if (hint) {
      ctx.onAfterCleanup(() => {
        if (process.stdout.isTTY) {
          process.stdout.write(formatResumeHint(hint))
        }
      })
    }
  }
}
