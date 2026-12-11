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
  listDetachedRexPids,
  listReopenableSessions,
  recordClosedSession,
  resolveReopenCwd,
  terminateDetachedRexPids,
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

  test("treats live Zaly processes in Rex's undo-close grace window as reopenable ahead of older exits", () => {
    const { acpDir, closedPath, restoreDir } = makeTempDirs()
    const now = 1_900_000_000_000

    // 1. Idle tab closed in Rex seconds ago: PID 5001 is still alive during Rex's ~60s undo grace,
    //    but its rexBlock is no longer placed in any visible window. Even though updatedAt is 30m old,
    //    it was closed right now and must outrank older exits.
    writeFileSync(
      join(acpDir, "5001.json"),
      JSON.stringify({
        agent: "agy",
        cwd: "/repo/just-closed",
        model: "gemini-4-neon",
        pid: 5001,
        reasoning: "high",
        rexBlock: "block:closed-undo",
        sessionId: "sess-rex-undo-grace",
        title: "Just Closed Tab",
        updatedAt: Math.floor((now - 30 * 60_000) / 1000),
      })
    )

    // 2. Truly visible tab in Rex: PID 5002 is alive AND its rexBlock is placed -> must be excluded.
    writeFileSync(
      join(acpDir, "5002.json"),
      JSON.stringify({
        agent: "agy",
        cwd: "/repo/visible",
        pid: 5002,
        rexBlock: "block:still-visible",
        sessionId: "sess-still-visible",
        title: "Still Open",
        updatedAt: Math.floor((now - 10_000) / 1000),
      })
    )

    // 3. Previous clean exit from 5 minutes ago.
    recordClosedSession(
      {
        agent: "agy",
        closedAt: now - 5 * 60_000,
        cwd: "/repo/older",
        reason: "exit",
        sessionId: "sess-older-exit",
        title: "Older Closed Tab",
      },
      closedPath
    )

    const placedRexBlocks = new Set(["block:still-visible"])
    const opts = {
      acpDir,
      closedPath,
      isPidAlive: (pid: number) => pid === 5001 || pid === 5002,
      now: () => now,
      placedRexBlocks,
      restoreDir,
    }

    const list = listReopenableSessions(opts)
    expect(list.map((e) => e.sessionId)).toEqual(["sess-rex-undo-grace", "sess-older-exit"])
    expect(list[0]).toMatchObject({
      closedAt: now,
      reason: "signal",
      rexBlock: "block:closed-undo",
      sessionId: "sess-rex-undo-grace",
    })

    // Fail-closed: if Rex lookup fails (undefined), live PIDs stay treated as active.
    const fallbackList = listReopenableSessions({
      acpDir,
      closedPath,
      getPlacedRexBlocks: () => undefined,
      isPidAlive: (pid: number) => pid === 5001 || pid === 5002,
      now: () => now,
      restoreDir,
    })
    expect(fallbackList.map((e) => e.sessionId)).toEqual(["sess-older-exit"])
  })

  test("excludes session if another placed Rex pane is actively showing it and breaks ties by recent activity", () => {
    const { acpDir, closedPath, restoreDir } = makeTempDirs()
    const now = 1_900_000_000_000

    // Same session has both an old unplaced block and a currently placed block -> active (excluded).
    writeFileSync(
      join(acpDir, "6001.json"),
      JSON.stringify({
        agent: "agy",
        cwd: "/repo/dup",
        pid: 6001,
        rexBlock: "block:old-unplaced",
        sessionId: "sess-reopened-elsewhere",
        updatedAt: Math.floor((now - 120_000) / 1000),
      })
    )
    writeFileSync(
      join(acpDir, "6002.json"),
      JSON.stringify({
        agent: "agy",
        cwd: "/repo/dup",
        pid: 6002,
        rexBlock: "block:new-placed",
        sessionId: "sess-reopened-elsewhere",
        updatedAt: Math.floor((now - 5000) / 1000),
      })
    )

    // Two unplaced undo-grace blocks -> tie-break prefers the one with newer activity.
    writeFileSync(
      join(acpDir, "6003.json"),
      JSON.stringify({
        agent: "agy",
        cwd: "/repo/a",
        pid: 6003,
        rexBlock: "block:unplaced-older-activity",
        sessionId: "sess-a",
        updatedAt: Math.floor((now - 600_000) / 1000),
      })
    )
    writeFileSync(
      join(acpDir, "6004.json"),
      JSON.stringify({
        agent: "agy",
        cwd: "/repo/b",
        pid: 6004,
        rexBlock: "block:unplaced-newer-activity",
        sessionId: "sess-b",
        updatedAt: Math.floor((now - 10_000) / 1000),
      })
    )

    const list = listReopenableSessions({
      acpDir,
      closedPath,
      isPidAlive: (pid) => pid >= 6001 && pid <= 6004,
      now: () => now,
      placedRexBlocks: new Set(["block:new-placed"]),
      restoreDir,
    })
    expect(list.map((e) => e.sessionId)).toEqual(["sess-b", "sess-a"])
  })

  test("finds, terminates, and consumes lingering Rex undo-grace processes without touching visible panes", async () => {
    const { acpDir, closedPath, restoreDir } = makeTempDirs()
    const detachedAcpFile = join(acpDir, "7001.json")
    const detachedRestoreFile = join(restoreDir, "block_unplaced.json")
    const visibleAcpFile = join(acpDir, "7002.json")

    writeFileSync(
      detachedAcpFile,
      JSON.stringify({
        agent: "agy",
        cwd: "/repo/a",
        pid: 7001,
        rexBlock: "block:unplaced",
        sessionId: "sess-target",
        updatedAt: 1_800_000_000,
      })
    )
    writeFileSync(
      detachedRestoreFile,
      JSON.stringify({
        agent: "agy",
        cwd: "/repo/a",
        pid: 7001,
        rexBlock: "block:unplaced",
        sessionId: "sess-target",
        updatedAt: 1_800_000_000,
      })
    )
    writeFileSync(
      visibleAcpFile,
      JSON.stringify({
        agent: "agy",
        cwd: "/repo/b",
        pid: 7002,
        rexBlock: "block:visible",
        sessionId: "sess-other",
        updatedAt: 1_800_000_000,
      })
    )

    const alive = new Set([7001, 7002])
    const opts = {
      acpDir,
      closedPath,
      isPidAlive: (pid: number) => alive.has(pid),
      placedRexBlocks: new Set(["block:visible"]),
      restoreDir,
    }

    expect(listDetachedRexPids("sess-target", opts)).toEqual([7001])
    expect(listDetachedRexPids("sess-other", opts)).toEqual([])

    const signaled: { pid: number; signal: NodeJS.Signals }[] = []
    await terminateDetachedRexPids([7001, 7001, 1, process.pid], {
      isPidAlive: (pid) => alive.has(pid),
      pollMs: 1,
      sendSignal: (pid, signal) => {
        signaled.push({ pid, signal })
        alive.delete(pid)
      },
      sleep: async () => {},
      timeoutMs: 100,
    })
    expect(signaled).toEqual([{ pid: 7001, signal: "SIGTERM" }])

    // Even if a lingering snapshot file remains, consumeClosedSession prunes unplaced snapshots
    // while preserving visible panes.
    alive.add(7001)
    consumeClosedSession("sess-target", opts)
    expect(existsSync(detachedAcpFile)).toBe(false)
    expect(existsSync(detachedRestoreFile)).toBe(false)
    expect(existsSync(visibleAcpFile)).toBe(true)
  })
})
