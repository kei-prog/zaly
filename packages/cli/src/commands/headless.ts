import type { Readable } from "node:stream"
import type { CliContext } from "../core/ctx.ts"

import { Skills } from "@zaly/agent"
import { justText } from "@zaly/ai"
import { hasColors } from "@zaly/shared/env"
import { loadAgent } from "../core/agent.ts"
import { shouldResumeLatest } from "../core/session.ts"

export async function readPrompt(
  ctx: CliContext,
  stdin: Readable & { isTTY?: boolean } = process.stdin,
  warningMs = 3000
): Promise<string> {
  const ret: string[] = []

  if (ctx.flags.prompt) ret.push(ctx.flags.prompt)

  if (!stdin.isTTY) {
    const { text } = await import("node:stream/consumers")
    const timer = setTimeout(() => ctx.warn("No input from stdin yet; still waiting."), warningMs)
    async function* chunks() {
      for await (const chunk of stdin) {
        clearTimeout(timer)
        yield chunk
      }
    }
    try {
      ret.push(await text(chunks()))
    } finally {
      clearTimeout(timer)
    }
  }
  return ret
    .map((s) => s.trim())
    .filter(Boolean)
    .join("\n\n")
}

export async function run(ctx: CliContext): Promise<void> {
  const prompt = await readPrompt(ctx)
  if (!prompt.trim())
    throw new Error(
      "No prompt provided for non-interactive mode.\nPipe input or pass `--prompt <text>`"
    )

  if (ctx.isAcp) {
    await runAcpHeadless(ctx, prompt)
    return
  }

  if (ctx.flags.session !== undefined || ctx.flags.resume === true)
    throw new Error(
      "Non-interactive mode starts a fresh session and cannot be used with --session or --resume."
    )

  await ctx.plugins.load()
  if (ctx.flags.mcp !== false && ctx.mcp.configuredNames().length > 0) {
    await ctx.mcp.connectAll()
  }

  const paths = ctx.$.skills.enabled ? await ctx.config.resources.skills() : []
  const skills = await Skills.load({ paths })
  const { agent } = await loadAgent(ctx, { heartbeatMs: undefined, session: {}, skills })

  try {
    if (!agent.model) throw new Error("No model loaded. Pass --model <provider/model>.")

    const plain = new Set(["text", "txt", "plain", "plaintext"])

    let format = ctx.flags.format?.trim().toLowerCase()
    if (["md", "markdown"].includes(format ?? "")) format = undefined
    else if (format && plain.has(format)) format = "text"

    const notif: string[] = [
      "Running prompt in non-interactive mode, so the agent will not ask for clarifications.",
    ]
    if (format === "json") notif.push("Expecting a JSON object or list as the response.")
    else if (format) notif.push(`Expecting a \`${format}\` formatted response.`)
    agent.notify("headless", notif.join("\n"))

    agent.send({ content: prompt, role: "user" }, { run: false })
    const kind = await agent.run()
    if (kind !== "natural") {
      throw agent.lastStop?.error ?? new Error(agent.lastStop?.reason ?? `Agent stopped: ${kind}`)
    }
    const reply = agent.messages.findLast((msg) => msg.role === "assistant")
    const content = reply?.content
    const text = justText(content ?? "").trim()
    await renderHeadlessOutput(ctx, text)
  } finally {
    await ctx.mcp.close()
    await agent.dispose()
    await agent.session.close()
  }
}

async function runAcpHeadless(ctx: CliContext, prompt: string): Promise<void> {
  const [{ AcpBackend }, { resolveAcpAgent }] = await Promise.all([
    import("../acp/backend.ts"),
    import("../acp/presets.ts"),
  ])
  const agent = resolveAcpAgent({
    agent: ctx.effectiveAgent,
    agentCmd: ctx.flags.agentCmd,
    configured: ctx.$.agents,
    env: ctx.systemEnv,
  })
  if (!agent) throw new Error("ACP agent configuration could not be resolved")

  const autoApprove = ctx.flags.permission === "yolo" || ctx.flags.yolo === true
  const extraMcpServers =
    ctx.flags.mcp === false
      ? []
      : await ctx.mcp.resolveAcpForwardServers({
          forwardAll: ctx.flags.forwardMcp === true,
        })
  const backend = await AcpBackend.connect({
    agent,
    cwd: ctx.config.paths.cwd,
    env: {
      ...ctx.systemEnv,
      ...agent.env,
    },
    extraMcpServers,
    logger: ctx.logger.child("acp"),
    mode: ctx.flags.agentMode,
    model: ctx.flags.model,
    onPermission: async (req) => {
      if (!autoApprove) return { outcome: { outcome: "cancelled" } }
      const allow = req.options.find((o) => o.kind === "allow_once" || o.kind === "allow_always")
      return allow
        ? { outcome: { optionId: allow.optionId, outcome: "selected" } }
        : { outcome: { outcome: "cancelled" } }
    },
    reasoning: ctx.flags.reasoning,
    resumeLatest: shouldResumeLatest(ctx.flags),
    sessionId: ctx.flags.new ? undefined : ctx.flags.session,
    tools: ctx.effectiveAgentTools,
    version: typeof __VERSION__ === "string" ? __VERSION__ : "0.5.0",
  })

  try {
    const reply = await backend.runSingle(prompt)
    await renderHeadlessOutput(ctx, reply)
  } finally {
    await backend.dispose()
  }
}

async function renderHeadlessOutput(ctx: CliContext, text: string): Promise<void> {
  const plain = new Set(["text", "txt", "plain", "plaintext"])
  let format = ctx.flags.format?.trim().toLowerCase()
  if (["md", "markdown"].includes(format ?? "")) format = undefined
  else if (format && plain.has(format)) format = "text"

  const render = async (str: string, lang?: string) => {
    if (!str.trim()) return
    if (hasColors && lang !== "text") {
      if (!lang) return ctx.log(str)
      const { codeToAnsi, shikiTheme } = await import("@zaly/tui")
      const theme = await ctx.theme()
      str = await codeToAnsi(str, lang, { theme: shikiTheme(theme) })
    }
    process.stdout.write(str.endsWith("\n") ? str : `${str}\n`)
  }

  if (format && format !== "text") {
    const { shikiLangs } = await import("@zaly/tui")
    const langs = await shikiLangs()
    const lang = (l?: string) => {
      if (!l) return undefined
      l = langs.get(l) ?? l
      return plain.has(l) ? undefined : l
    }
    format = lang(format)
    const blocks = parseCodeBlocks(text)
    const block =
      blocks.find((b) => lang(b.lang) === format) ??
      blocks.find((b) => format?.startsWith("json") && lang(b.lang) === "json") ??
      blocks.find((b) => lang(b.lang) === undefined)
    let code = block?.code ?? text
    let valid = !!block || !blocks.length
    if (format === "json") {
      const { parseJson } = await import("@zaly/ai")
      const parsed = /[[{]/.test(code) ? await parseJson(code) : undefined
      if (parsed?.success && parsed.data !== null && typeof parsed.data === "object") {
        code = JSON.stringify(parsed.data, undefined, 2)
        valid = true
      } else {
        process.stderr.write(`${text.trimEnd()}\n`)
        throw new Error(`Agent did not return a valid JSON object or list`)
      }
    }
    if (valid) {
      await render(code, lang(format) ?? format)
      return
    }
  }

  await render(text, format === "text" ? "text" : undefined)
}

export function parseCodeBlocks(str: string): { code: string; lang?: string }[] {
  const blocks: { code: string; lang?: string }[] = []
  let fence: { marker: string; length: number; indent: number; lang?: string } | undefined
  let lines: string[] = []

  for (const line of str.split(/\r?\n/)) {
    const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line)

    if (!fence) {
      if (!match) continue
      const [, indent, marker, info] = match
      if (marker.startsWith("`") && info.includes("`")) continue
      fence = {
        indent: indent.length,
        lang: info.trim().split(/\s+/, 1)[0].toLowerCase() || undefined,
        length: marker.length,
        marker: marker[0],
      }
      lines = []
      continue
    }

    if (
      match &&
      match[2].startsWith(fence.marker) &&
      match[2].length >= fence.length &&
      /^[ \t]*$/.test(match[3])
    ) {
      const code = lines.join("\n")
      blocks.push(fence.lang ? { code, lang: fence.lang } : { code })
      fence = undefined
    } else {
      const indent = /^ */.exec(line)![0].length
      lines.push(line.slice(Math.min(indent, fence.indent)))
    }
  }

  return blocks
}
