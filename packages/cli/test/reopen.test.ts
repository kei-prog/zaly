import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "pathe"
import { afterEach, describe, expect, test } from "vitest"
import {
  buildReopenArgs,
  buildReopenCommand,
  buildReopenFlags,
  consumeClosedSession,
  formatClosedSessionLine,
  listReopenableSessions,
  recordClosedSession,
  resolveReopenCwd,
} from "../src/core/closed-sessions.ts"

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).toReversed()) fn()
})

function makeTempDirs() {
  const root = mkdtempSync(join(tmpdir(), "zaly-reopen-test-"))
  cleanups.push(() => rmSync(root, { force: true, recursive: true }))
  const acpDir = join(root, "acp")
  const restoreDir = join(root, "rex-restore")
  const closedPath = join(root, "closed-sessions.jsonl")
  mkdirSync(acpDir, { recursive: true })
  mkdirSync(restoreDir, { recursive: true })
  return { acpDir, closedPath, restoreDir, root }
}

describe("closed-sessions & zaly reopen", () => {
  test("merges journal, dead rex-restore snapshots, and dead SIGKILL acp files while excluding live sessions", () => {
    const { acpDir, closedPath, restoreDir } = makeTempDirs()

    // 1. Live session (pid 1001) — must be excluded even if also present in journal/restore
    writeFileSync(
      join(acpDir, "1001.json"),
      JSON.stringify({
        agent: "agy",
        cwd: "/repo/live",
        pid: 1001,
        sessionId: "sess-live",
        title: "Currently Open",
        updatedAt: 1_700_000_500,
      })
    )
    recordClosedSession(
      {
        agent: "agy",
        closedAt: 1_700_000_600_000,
        cwd: "/repo/live",
        reason: "exit",
        sessionId: "sess-live",
        title: "Currently Open",
      },
      closedPath
    )

    // 2. Rex tab deleted (SIGHUP/SIGTERM) — present in rex-restore with dead pid 2002
    writeFileSync(
      join(restoreDir, "block_dead.json"),
      JSON.stringify({
        agent: "claude",
        agentTools: [],
        cwd: "/repo/frontend",
        mode: "auto",
        model: "claude-opus-5-5",
        pid: 2002,
        reasoning: "high",
        rexBlock: "block:dead",
        rexSession: "session:zaly",
        sessionId: "sess-rex-deleted",
        title: "UI Fix",
        updatedAt: 1_700_000_300,
      })
    )

    // 3. SIGKILL / crash — only dead acp/<pid>.json remains (no journal entry)
    writeFileSync(
      join(acpDir, "3003.json"),
      JSON.stringify({
        agent: "agy",
        cwd: "/repo/backend",
        model: "gemini-4-neon",
        pid: 3003,
        sessionId: "sess-sigkilled",
        title: "DB Migration",
        updatedAt: 1_700_000_400,
      })
    )

    // 4. Clean user quit in journal (most recent)
    recordClosedSession(
      {
        agent: "agy",
        closedAt: 1_900_000_000_000,
        cwd: "/repo/docs",
        reason: "exit",
        sessionId: "sess-clean-exit",
        title: "Docs Polish",
      },
      closedPath
    )

    const list = listReopenableSessions({
      acpDir,
      closedPath,
      isPidAlive: (pid) => pid === 1001,
      restoreDir,
    })

    expect(list.map((e) => e.sessionId)).toEqual([
      "sess-clean-exit",
      "sess-sigkilled",
      "sess-rex-deleted",
    ])
    expect(list[2]).toMatchObject({
      agent: "claude",
      cwd: "/repo/frontend",
      mode: "auto",
      model: "claude-opus-5-5",
      reasoning: "high",
      rexSession: "session:zaly",
      title: "UI Fix",
    })
  })

  test("consumeClosedSession pops the reopened session from journal and prunes dead snapshot files", () => {
    const { acpDir, closedPath, restoreDir } = makeTempDirs()
    const deadRestoreFile = join(restoreDir, "block_1.json")
    const deadAcpFile = join(acpDir, "4004.json")

    writeFileSync(
      deadRestoreFile,
      JSON.stringify({
        agent: "agy",
        cwd: "/repo/a",
        pid: 4004,
        sessionId: "sess-1",
        updatedAt: 1_800_000_100,
      })
    )
    writeFileSync(
      deadAcpFile,
      JSON.stringify({
        agent: "agy",
        cwd: "/repo/a",
        pid: 4004,
        sessionId: "sess-1",
        updatedAt: 1_800_000_100,
      })
    )
    recordClosedSession(
      {
        agent: "agy",
        closedAt: 1_800_000_200_000,
        cwd: "/repo/a",
        reason: "signal",
        sessionId: "sess-1",
      },
      closedPath
    )
    recordClosedSession(
      {
        agent: "claude",
        closedAt: 1_800_000_050_000,
        cwd: "/repo/b",
        reason: "exit",
        sessionId: "sess-2",
      },
      closedPath
    )

    const storeOpts = { acpDir, closedPath, isPidAlive: () => false, restoreDir }
    expect(listReopenableSessions(storeOpts).map((e) => e.sessionId)).toEqual(["sess-1", "sess-2"])

    consumeClosedSession("sess-1", storeOpts)
    expect(existsSync(deadRestoreFile)).toBe(false)
    expect(existsSync(deadAcpFile)).toBe(false)
    // Next reopen pops the second closed tab cleanly (Ctrl+Shift+T stack behavior)
    expect(listReopenableSessions(storeOpts).map((e) => e.sessionId)).toEqual(["sess-2"])
  })

  test("builds accurate reopen argv, flags, commands, and cwd fallback", () => {
    const { root } = makeTempDirs()
    const acpEntry = {
      agent: "claude",
      agentTools: [],
      closedAt: Date.now() - 120_000,
      cwd: root,
      mode: "accept-edits",
      model: "opus",
      reason: "signal" as const,
      reasoning: "high",
      sessionId: "sess-abc",
      title: "Fix Auth",
    }

    expect(buildReopenArgs(acpEntry)).toEqual([
      "--agent",
      "claude",
      "--session",
      "sess-abc",
      "--model",
      "opus",
      "--reasoning",
      "high",
      "--agent-mode",
      "accept-edits",
      "--no-agent-tools",
    ])
    expect(buildReopenFlags(acpEntry)).toEqual({
      agent: "claude",
      agentMode: "accept-edits",
      agentTools: false,
      model: "opus",
      reasoning: "high",
      session: "sess-abc",
    })
    expect(buildReopenCommand(acpEntry, root)).toBe(
      "zaly --agent claude --session sess-abc --model opus --reasoning high --agent-mode accept-edits --no-agent-tools"
    )
    expect(buildReopenCommand(acpEntry, "/other")).toContain(`cd ${root} && zaly --agent claude`)

    const localEntry = {
      agent: "local",
      closedAt: Date.now(),
      cwd: "/nonexistent/path/that/was/deleted",
      reason: "exit" as const,
      sessionId: "local-123",
    }
    expect(resolveReopenCwd(localEntry.cwd)).toBe(homedir())
    expect(buildReopenArgs(localEntry)).toEqual(["--local", "--session", "local-123"])
    expect(buildReopenFlags(localEntry)).toEqual({ local: true, session: "local-123" })
    expect(formatClosedSessionLine(acpEntry, 1)).toContain("1. [claude] Fix Auth")
  })
})
