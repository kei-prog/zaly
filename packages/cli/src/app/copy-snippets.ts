import { normalizeCopyText } from "./copy-history.ts"

export type CopySnippetKind = "code" | "command"

export type ExtractedCopySnippet = {
  /** Normalized raw text to place on the clipboard (no terminal wrap, safe `$ ` stripping). */
  copyText: string
  /** Source construct in the markdown message. */
  format: "fenced" | "inline"
  /** Executable command suggestion vs general code block. */
  kind: CopySnippetKind
  /** Optional lowercase fence language tag (e.g. `"bash"`, `"ts"`). */
  language?: string
  /**
   * Non-empty raw lines from the snippet (trimmed, before `$ ` stripping) used to
   * locate the snippet's rendered row/column range inside the stream span.
   */
  matchLines: string[]
  /** 0-based appearance order inside the source markdown. */
  order: number
}

export type ExtractCopySnippetsOpts = {
  /** Registered Zaly slash command names (without leading `/`, e.g. `"compact"`, `"copy"`). */
  slashCommands?: ReadonlySet<string>
}

const PREVIEW_MAX_CHARS = 72

const SHELL_LANGUAGES = new Set([
  "bash",
  "bat",
  "cmd",
  "console",
  "fish",
  "nu",
  "nushell",
  "powershell",
  "ps1",
  "pwsh",
  "sh",
  "shell",
  "shellsession",
  "zsh",
])

/**
 * Commands that are clearly CLI executables when followed by arguments/flags.
 * Kept distinct from English prose verbs (`AMBIGUOUS_CLI_COMMANDS`) so inline
 * backtick phrases rarely false-positive.
 */
const CLEAR_CLI_COMMANDS = new Set([
  "agy",
  "agyr",
  "alembic",
  "apt",
  "apt-get",
  "asdf",
  "atlas",
  "awk",
  "aws",
  "az",
  "brew",
  "btop",
  "buf",
  "bun",
  "bundle",
  "bunx",
  "cargo",
  "ccswap",
  "cd",
  "cf",
  "chezmoi",
  "chmod",
  "chown",
  "claude",
  "cmake",
  "codex",
  "cp",
  "curl",
  "deno",
  "df",
  "direnv",
  "docker",
  "docker-compose",
  "drizzle-kit",
  "du",
  "fd",
  "ffmpeg",
  "fly",
  "flyctl",
  "fnm",
  "fzf",
  "gcloud",
  "gh",
  "ghq",
  "git",
  "goose",
  "gpg",
  "grep",
  "gzip",
  "hc",
  "helm",
  "htop",
  "hyprctl",
  "journalctl",
  "jq",
  "kanata",
  "kubectl",
  "launchctl",
  "ll",
  "ln",
  "loginctl",
  "ls",
  "lsof",
  "magick",
  "mkdir",
  "mise",
  "mongosh",
  "mv",
  "netstat",
  "nix",
  "node",
  "npm",
  "npx",
  "nvim",
  "omarex",
  "op",
  "opencode",
  "openssl",
  "pacman",
  "paru",
  "pbcopy",
  "pbpaste",
  "pgrep",
  "pi",
  "pip",
  "pip3",
  "pkill",
  "pnpm",
  "podman",
  "prisma",
  "protoc",
  "ps",
  "psql",
  "pwd",
  "pytest",
  "python",
  "python3",
  "rails",
  "redis-cli",
  "rex",
  "rg",
  "rm",
  "rsync",
  "rtk",
  "ruby",
  "rustc",
  "rustup",
  "scp",
  "sed",
  "sentry",
  "sops",
  "sqlc",
  "sqlite3",
  "ss",
  "ssh",
  "stripe",
  "sudo",
  "supabase",
  "systemctl",
  "tailscale",
  "tar",
  "tee",
  "terraform",
  "tmux",
  "tofu",
  "tsx",
  "uniq",
  "unzip",
  "uv",
  "vercel",
  "vim",
  "vitest",
  "wc",
  "wget",
  "wl-copy",
  "wl-paste",
  "wrangler",
  "xargs",
  "xclip",
  "xdg-open",
  "yarn",
  "yay",
  "za",
  "zaly",
  "zellij",
  "zip",
  "zstd",
])

/**
 * CLI commands that overlap with everyday English words/identifiers; require
 * stronger command syntax in their arguments (flags, paths, URLs, pipes, etc.).
 */
const AMBIGUOUS_CLI_COMMANDS = new Set([
  "age",
  "bat",
  "cat",
  "code",
  "convert",
  "env",
  "find",
  "free",
  "head",
  "just",
  "kill",
  "less",
  "make",
  "open",
  "pass",
  "screen",
  "sort",
  "tail",
  "test",
  "time",
  "top",
  "touch",
  "watch",
])

const GO_SUBCOMMANDS = new Set([
  "bug",
  "build",
  "clean",
  "doc",
  "env",
  "fix",
  "fmt",
  "generate",
  "get",
  "install",
  "list",
  "mod",
  "run",
  "telemetry",
  "test",
  "tool",
  "version",
  "vet",
  "work",
])

/** Shell wrappers/prefixes stripped before inspecting the leading command token. */
const COMMAND_WRAPPERS = new Set([
  "command",
  "env",
  "exec",
  "nohup",
  "rtk",
  "sudo",
  "time",
  "watch",
])

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+/
const SHORTCUT_RE =
  /^(?:(?:ctrl|cmd|alt|opt|option|shift|super|meta|mod)[+-])+[a-z0-9[\]\\;',./`=-]+$/i
const URL_RE = /^[a-z][a-z0-9+.-]*:\/\//i
const SCRIPT_EXT_RE = /\.(?:sh|bash|zsh|fish|py|rb|pl|mjs|cjs|ts|js|command)$/i
const VALID_CMD_TOKEN_RE = /^[A-Za-z0-9._/~-][A-Za-z0-9._/~:-]*$/
const SHELL_PROMPT_LINE_RE = /^([ \t]*)([$%])[ \t]+(\S.*)$/

/**
 * Strip uniform `$ ` / `% ` shell prompt prefixes when EVERY non-empty,
 * non-comment, non-continuation line in a shell snippet is prefixed with one.
 * Leaves transcripts with mixed command output untouched so output isn't
 * misconstrued as executable commands.
 */
export function stripUniformShellPrompts(raw: string): string {
  const lines = raw.split("\n")
  let promptCount = 0
  let inContinuation = false

  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.length === 0) {
      inContinuation = false
      continue
    }
    if (inContinuation) {
      inContinuation = trimmed.endsWith("\\")
      continue
    }
    if (trimmed.startsWith("#")) continue

    if (!SHELL_PROMPT_LINE_RE.test(line)) {
      return raw
    }
    promptCount += 1
    inContinuation = trimmed.endsWith("\\")
  }

  if (promptCount === 0) return raw

  const out: string[] = []
  inContinuation = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.length === 0) {
      inContinuation = false
      out.push(line)
      continue
    }
    if (inContinuation) {
      inContinuation = trimmed.endsWith("\\")
      out.push(line)
      continue
    }
    if (trimmed.startsWith("#")) {
      out.push(line)
      continue
    }
    const match = SHELL_PROMPT_LINE_RE.exec(line)
    if (match) {
      out.push(`${match[1]}${match[3]}`)
      inContinuation = trimmed.endsWith("\\")
    } else {
      out.push(line)
    }
  }
  return out.join("\n")
}

function stripCommandPrefixes(input: string): {
  command: string
  hadWrapper: boolean
  rest: string
} {
  let s = input.trim()
  let hadWrapper = false

  // Strip leading `KEY=val ` assignments
  for (let m = ENV_ASSIGN_RE.exec(s); m; m = ENV_ASSIGN_RE.exec(s)) {
    s = s.slice(m[0].length).trimStart()
    hadWrapper = true
  }

  // Strip known wrappers (`sudo `, `rtk `, `env `, etc.) along with short flags like `sudo -u root`
  for (let depth = 0; depth < 4; depth++) {
    const firstSpace = s.search(/\s/)
    if (firstSpace === -1) break
    const tok = s.slice(0, firstSpace)
    if (!COMMAND_WRAPPERS.has(tok)) break
    hadWrapper = true
    s = s.slice(firstSpace).trimStart()
    // Skip simple `-flag` options belonging to the wrapper itself (e.g. `sudo -E`, `env -i`)
    while (/^-[A-Za-z0-9]+\s+/.test(s)) {
      const sp = s.search(/\s/)
      if (sp === -1) break
      s = s.slice(sp).trimStart()
    }
    // Re-strip any KEY=val after `env`
    for (let m = ENV_ASSIGN_RE.exec(s); m; m = ENV_ASSIGN_RE.exec(s)) {
      s = s.slice(m[0].length).trimStart()
    }
  }

  const spaceIdx = s.search(/\s/)
  if (spaceIdx === -1) {
    return { command: s, hadWrapper, rest: "" }
  }
  return {
    command: s.slice(0, spaceIdx),
    hadWrapper,
    rest: s.slice(spaceIdx).trim(),
  }
}

function hasStrongShellArgSignal(rest: string): boolean {
  if (!rest) return false
  if (/(?:^|\s)--?[A-Za-z0-9]/.test(rest)) return true
  if (/(?:&&|\|\||[|;<>])/.test(rest)) return true
  if (/(?:^|\s)(?:\.\.?\/|~\/|\/[^\s]+)/.test(rest)) return true
  if (/https?:\/\//i.test(rest)) return true
  if (/(?:^|\s)[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,8}(?:\s|$)/.test(rest)) return true
  if (/["'`$]/.test(rest)) return true
  return false
}

/**
 * Determine whether a single-line inline backtick span is an actionable command
 * suggestion (as opposed to an identifier, file path, shortcut, or code token).
 */
export function classifyInlineCommand(
  rawSpan: string,
  slashCommands?: ReadonlySet<string>
): string | undefined {
  const trimmed = rawSpan.trim()
  if (trimmed.length < 2 || trimmed.includes("\n") || trimmed.includes("\r")) {
    return undefined
  }

  // Case 1: Registered Zaly slash command (`/compact`, `/model gemini-4-neon`, etc.)
  if (trimmed.startsWith("/")) {
    if (!slashCommands || slashCommands.size === 0) return undefined
    const m = /^\/([A-Za-z0-9][A-Za-z0-9_-]*)(?:\s+(.*))?$/.exec(trimmed)
    if (!m) return undefined
    const cmdName = m[1]!
    if (!slashCommands.has(cmdName)) return undefined
    return trimmed
  }

  // Case 2: Explicit `$ cmd` prompt inside inline backticks
  const promptMatch = /^\$\s+(\S.*)$/.exec(trimmed)
  if (promptMatch) {
    return promptMatch[1]!.trim()
  }

  // Reject obvious non-commands (allow `./script` execution while rejecting `.env`, `..`, etc.)
  if (URL_RE.test(trimmed)) return undefined
  if (SHORTCUT_RE.test(trimmed)) return undefined
  if (/^[{[(<"'/@#!*?:,=]/.test(trimmed)) return undefined
  if (trimmed.startsWith(".") && !trimmed.startsWith("./")) return undefined
  if (/^\w+\(.*\)$/.test(trimmed)) return undefined

  const { command, hadWrapper, rest } = stripCommandPrefixes(trimmed)
  if (!command || !VALID_CMD_TOKEN_RE.test(command)) return undefined

  // Explicit relative/home script execution (`./deploy.sh`, `./bin/run --check`, `~/bin/foo bar`)
  if (command.startsWith("./") || command.startsWith("~/")) {
    if (rest.length > 0 || SCRIPT_EXT_RE.test(command)) {
      return trimmed
    }
    return undefined
  }

  // Reject bare file paths like `packages/cli/src/app.ts` or `foo.rs:12`
  if (command.includes("/") && !hadWrapper) return undefined

  const lowerCmd = command.toLowerCase()

  // Shell `export FOO=bar` (never JS/TS `export const ...` or `export function ...`)
  if (lowerCmd === "export") {
    if (/^(?:-[pnf]\s+)?[A-Za-z_][A-Za-z0-9_]*=/.test(rest)) {
      return trimmed
    }
    return undefined
  }

  // `go <subcommand>` (avoids English phrases like `go back`)
  if (lowerCmd === "go") {
    const sub = rest.split(/\s+/)[0]?.toLowerCase() ?? ""
    if (sub && GO_SUBCOMMANDS.has(sub)) {
      return trimmed
    }
    return undefined
  }

  // Known unmistakable CLI executable
  if (CLEAR_CLI_COMMANDS.has(lowerCmd) || lowerCmd.startsWith("omarchy-")) {
    if (rest.length > 0 || hadWrapper) {
      return trimmed
    }
    return undefined
  }

  // Ambiguous English-word CLI executable (`make`, `find`, `open`, `kill`, ...)
  if (AMBIGUOUS_CLI_COMMANDS.has(lowerCmd)) {
    if (rest.length > 0 && (hadWrapper || hasStrongShellArgSignal(rest))) {
      return trimmed
    }
    return undefined
  }

  // Shell pipeline / chain (`mytool --check | grep err`, `cmd1 --a && cmd2 --b`)
  // Require at least one segment to look like a real command (flag, path, or known binary)
  // so JS/TS boolean expressions like `a && b` or `foo || bar` never false-positive.
  if (/\s+(?:&&|\|\||\|)\s+\S/.test(trimmed)) {
    const segments = trimmed.split(/\s+(?:&&|\|\||\|)\s+/)
    const hasRealShellSegment = segments.some((seg) => {
      const part = stripCommandPrefixes(seg)
      const lower = part.command.toLowerCase()
      if (part.hadWrapper) return true
      if (part.command.startsWith("./") || part.command.startsWith("~/")) return true
      if (CLEAR_CLI_COMMANDS.has(lower) || AMBIGUOUS_CLI_COMMANDS.has(lower)) return true
      if (/(?:^|\s)--?[A-Za-z0-9]/.test(part.rest)) return true
      if (/(?:^|\s)(?:\.\.?\/|~\/|\/[^\s]+)/.test(part.rest)) return true
      return false
    })
    if (hasRealShellSegment) {
      return trimmed
    }
  }

  return undefined
}

function looksLikeShellCodeBlock(body: string): boolean {
  const lines = body
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"))
  if (lines.length === 0) return false

  // All non-empty lines start with `$ ` or `% `
  if (lines.every((l) => /^[$%]\s+\S/.test(l))) return true

  // Otherwise check the first executable line
  const first = lines[0]!
  return classifyInlineCommand(first) !== undefined
}

/**
 * Sample non-empty lines from a code block for locating its rendered start and
 * end rows in the stream (handles top-clamped long blocks too).
 */
function sampleBlockMatchLines(body: string): string[] {
  const nonEmpty = body
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
  if (nonEmpty.length <= 6) return nonEmpty
  return [...nonEmpty.slice(0, 4), ...nonEmpty.slice(-2)]
}

/** Extract CommonMark inline backtick spans from a single non-fenced markdown line. */
function extractInlineBacktickSpans(line: string): string[] {
  const spans: string[] = []
  let i = 0
  while (i < line.length) {
    if (line[i] === "\\" && i + 1 < line.length && line[i + 1] === "`") {
      i += 2
      continue
    }
    if (line[i] !== "`") {
      i += 1
      continue
    }
    const tickStart = i
    while (i < line.length && line[i] === "`") i += 1
    const tickLen = i - tickStart

    // Search for an exact-length closing backtick run
    let j = i
    let closeStart = -1
    while (j < line.length) {
      if (line[j] !== "`") {
        j += 1
        continue
      }
      const runStart = j
      while (j < line.length && line[j] === "`") j += 1
      if (j - runStart === tickLen) {
        closeStart = runStart
        break
      }
    }

    if (closeStart === -1) {
      // Unclosed backtick run; continue scanning after it
      continue
    }

    let content = line.slice(i, closeStart)
    // CommonMark: strip one single leading and trailing space if both present and content isn't all spaces
    if (
      content.length >= 2 &&
      content.startsWith(" ") &&
      content.endsWith(" ") &&
      content.trim().length > 0
    ) {
      content = content.slice(1, -1)
    }
    spans.push(content)
    i = closeStart + tickLen
  }
  return spans
}

const FENCE_OPEN_RE = /^([ \t]*(?:>[ \t]*)*)(`{3,}|~{3,})([^\n]*)$/

/**
 * Extract fenced code blocks and actionable inline command suggestions from
 * raw assistant markdown, preserving exact source order.
 */
export function extractCopySnippets(
  markdown: string,
  opts: ExtractCopySnippetsOpts = {}
): ExtractedCopySnippet[] {
  const normalized = markdown.replace(/\r\n/g, "\n")
  const lines = normalized.split("\n")
  const snippets: ExtractedCopySnippet[] = []
  let order = 0

  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    const openMatch = FENCE_OPEN_RE.exec(line)
    if (openMatch) {
      const prefix = openMatch[1]!
      const fence = openMatch[2]!
      const info = openMatch[3]!.trim()
      const fenceChar = fence[0]!
      const fenceLen = fence.length
      // CommonMark: backtick fence info strings cannot contain backticks
      const validOpen = fenceChar === "~" || !info.includes("`")

      if (validOpen) {
        const quoteDepth = (prefix.match(/>/g) ?? []).length
        const stripQuotePrefix = (rawLine: string): string => {
          if (quoteDepth === 0) return rawLine
          let rest = rawLine
          for (let q = 0; q < quoteDepth; q++) {
            const m = /^[ \t]*>[ \t]?/.exec(rest)
            if (!m) break
            rest = rest.slice(m[0].length)
          }
          return rest
        }

        const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`)
        const bodyLines: string[] = []
        let closed = false
        let j = i + 1
        while (j < lines.length) {
          const stripped = stripQuotePrefix(lines[j]!)
          if (closeRe.test(stripped)) {
            closed = true
            break
          }
          bodyLines.push(stripped)
          j += 1
        }

        if (closed) {
          const rawBody = normalizeCopyText(bodyLines.join("\n"))
          if (rawBody.length > 0) {
            const rawLang = info.split(/\s+/)[0]?.toLowerCase() ?? ""
            const language = rawLang.length > 0 ? rawLang : undefined
            const isShell = language
              ? SHELL_LANGUAGES.has(language)
              : looksLikeShellCodeBlock(rawBody)
            const copyText = isShell ? stripUniformShellPrompts(rawBody) : rawBody
            if (copyText.length > 0) {
              snippets.push({
                copyText,
                format: "fenced",
                kind: isShell ? "command" : "code",
                language,
                matchLines: sampleBlockMatchLines(rawBody),
                order: order++,
              })
            }
          }
          i = j + 1
          continue
        }
      }
    }

    // Outside fenced blocks: extract actionable inline command spans
    for (const span of extractInlineBacktickSpans(line)) {
      const command = classifyInlineCommand(span, opts.slashCommands)
      if (!command) continue
      const matchText = span.trim()
      snippets.push({
        copyText: command,
        format: "inline",
        kind: "command",
        matchLines: [matchText],
        order: order++,
      })
    }

    i += 1
  }

  return snippets
}

/**
 * Deduplicate snippets within a single message by `copyText`, preferring fenced
 * code blocks over inline backtick mentions while keeping original order.
 */
export function deduplicateCopySnippets(
  snippets: readonly ExtractedCopySnippet[]
): ExtractedCopySnippet[] {
  const bestByText = new Map<string, ExtractedCopySnippet>()
  for (const snippet of snippets) {
    const existing = bestByText.get(snippet.copyText)
    if (!existing || (existing.format === "inline" && snippet.format === "fenced")) {
      bestByText.set(snippet.copyText, snippet)
    }
  }
  const chosen = new Set(bestByText.values())
  return snippets.filter((s) => chosen.has(s))
}

export function formatCopySnippetLabel(snippet: ExtractedCopySnippet): string {
  const icon = snippet.kind === "command" ? "$" : "⌘"
  const collapsed = snippet.copyText.replace(/\s+/g, " ").trim()
  const preview =
    collapsed.length > PREVIEW_MAX_CHARS
      ? `${collapsed.slice(0, PREVIEW_MAX_CHARS - 1)}…`
      : collapsed
  return `${icon} ${preview}`
}

export function formatCopySnippetDesc(snippet: ExtractedCopySnippet): string {
  const lines = snippet.copyText.length === 0 ? 0 : snippet.copyText.split("\n").length
  const lineUnit = lines === 1 ? "line" : "lines"
  const charUnit = snippet.copyText.length === 1 ? "char" : "chars"
  const kindTag = snippet.language ? `${snippet.kind} (${snippet.language})` : snippet.kind
  return `${kindTag} · ${lines} ${lineUnit} · ${snippet.copyText.length} ${charUnit}`
}
