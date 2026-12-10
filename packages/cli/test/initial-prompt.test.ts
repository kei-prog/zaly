import type { ArgsDef } from "citty"

import { parseArgs } from "citty"
import { expect, test } from "vitest"
import { Cli, mainCommand } from "../src/cli.ts"

test("--initial-prompt parses into flags.initialPrompt without forcing headless prompt mode", async () => {
  const cli = new Cli()
  const cmd = mainCommand(cli)
  const rawArgs = ["--initial-prompt=昨日のマージ済み PR を調べて"]
  await cli.setup(parseArgs(rawArgs, cmd.args as ArgsDef))
  try {
    expect(cli.ctx.flags.initialPrompt).toBe("昨日のマージ済み PR を調べて")
    expect(cli.ctx.flags.prompt).toBeUndefined()
  } finally {
    await cli.cleanup()
  }
})

test("--initial-prompt= preserves values starting with dashes and quotes", async () => {
  const cli = new Cli()
  const cmd = mainCommand(cli)
  const text = `- "test" --flag の確認`
  const rawArgs = [`--initial-prompt=${text}`]
  await cli.setup(parseArgs(rawArgs, cmd.args as ArgsDef))
  try {
    expect(cli.ctx.flags.initialPrompt).toBe(text)
    expect(cli.ctx.flags.prompt).toBeUndefined()
  } finally {
    await cli.cleanup()
  }
})
