import type { StreamSpan } from "@zaly/tui"

import { signal } from "@zaly/tui"

const MAX_HISTORY = 500
const PREVIEW_MAX_CHARS = 72

export type CopyEntryKind = "assistant" | "user"

export type CopyReservation = {
  /** Stream node id (`"copy-N"`) used to correlate with `StreamSpan.id`. */
  id: string
  kind: CopyEntryKind
  /** Monotonic 1-based sequence number. */
  seq: number
  /** 1-based turn index incremented on every user prompt. */
  turn: number
}

export type CopyHistoryEntry = CopyReservation & {
  /** Returns the latest raw text for this message (live signal while streaming/pending). */
  getText: () => string
}

export function getCopyHistory(app: { copyHistory?: CopyHistory }): CopyHistory | undefined {
  return app.copyHistory
}

/**
 * Normalize message text for clipboard copy: convert CRLF to LF, drop leading
 * blank lines and trailing whitespace, and preserve horizontal indentation.
 */
export function normalizeCopyText(raw: string): string {
  return raw.replace(/\r\n/g, "\n").replace(/^\n+/, "").trimEnd()
}

/**
 * Tracks rendered user inputs and assistant outputs in the active session so
 * copy hints can copy exact raw text (without terminal wrap or UI chrome) and
 * isolate each turn's final assistant output.
 */
export class CopyHistory {
  #next = 1
  #turn = 0
  #entries: CopyHistoryEntry[] = []
  #byId = new Map<string, CopyHistoryEntry>()
  #byKey = new Map<string, CopyReservation>()
  #keyById = new Map<string, string>()
  #rev = signal(0)

  get revision(): number {
    return this.#rev.get()
  }

  touch(): void {
    this.#rev.set((n) => n + 1)
  }

  reserve(kind: CopyEntryKind, key?: string): CopyReservation {
    if (key) {
      const existing = this.#byKey.get(key)
      if (existing) return existing
    }
    const seq = this.#next++
    if (kind === "user") this.#turn += 1
    const reservation: CopyReservation = {
      id: `copy-${seq}`,
      kind,
      seq,
      turn: this.#turn,
    }
    if (key) {
      this.#byKey.set(key, reservation)
      this.#keyById.set(reservation.id, key)
    }
    return reservation
  }

  attach(reservation: CopyReservation, getText: () => string): CopyHistoryEntry {
    const existing = this.#byId.get(reservation.id)
    if (existing) {
      existing.getText = getText
      return existing
    }
    const entry: CopyHistoryEntry = { ...reservation, getText }
    const last = this.#entries.at(-1)
    if (!last || last.seq < entry.seq) {
      this.#entries.push(entry)
    } else {
      const idx = this.#entries.findIndex((e) => e.seq > entry.seq)
      if (idx === -1) this.#entries.push(entry)
      else this.#entries.splice(idx, 0, entry)
    }
    this.#byId.set(entry.id, entry)
    if (this.#entries.length > MAX_HISTORY) {
      const removed = this.#entries.shift()
      if (removed) {
        this.#byId.delete(removed.id)
        const removedKey = this.#keyById.get(removed.id)
        if (removedKey) {
          this.#keyById.delete(removed.id)
          this.#byKey.delete(removedKey)
        }
      }
    }
    this.touch()
    return entry
  }

  record(kind: CopyEntryKind, getText: () => string): CopyHistoryEntry {
    return this.attach(this.reserve(kind), getText)
  }

  get(id: string): CopyHistoryEntry | undefined {
    return this.#byId.get(id)
  }

  /**
   * Return copyable entries in chronological (oldest-first) order:
   * - every non-empty user input
   * - only the final non-empty assistant output per turn
   *
   * When `spans` from `Stream.getSpans()` are supplied, turn boundaries follow
   * actual rendered stream order so queued/sticky user inputs never merge with
   * an earlier turn's trailing assistant output.
   */
  listTargets(spans?: readonly StreamSpan[]): CopyHistoryEntry[] {
    const nonEmpty = this.#entries.filter((entry) => normalizeCopyText(entry.getText()).length > 0)
    if (nonEmpty.length === 0) return []

    const spanById = new Map<string, StreamSpan>()
    if (spans) {
      for (const span of spans) {
        if (span.id) spanById.set(span.id, span)
      }
    }

    const ordered =
      spanById.size > 0
        ? nonEmpty.toSorted((a, b) => {
            const sa = spanById.get(a.id)
            const sb = spanById.get(b.id)
            if (sa && sb && sa.startRow !== sb.startRow) return sa.startRow - sb.startRow
            return a.seq - b.seq
          })
        : nonEmpty

    const useVisualTurns = spanById.size > 0
    let visualTurn = 0
    const entryTurn = new Map<string, number>()
    const lastAssistantByTurn = new Map<number, string>()

    for (const entry of ordered) {
      let turn: number
      if (useVisualTurns) {
        if (entry.kind === "user") visualTurn += 1
        turn = visualTurn
      } else {
        turn = entry.turn
      }
      entryTurn.set(entry.id, turn)
      if (entry.kind === "assistant") {
        lastAssistantByTurn.set(turn, entry.id)
      }
    }

    const out: CopyHistoryEntry[] = []
    for (const entry of ordered) {
      if (entry.kind === "user") {
        out.push(entry)
      } else {
        const turn = entryTurn.get(entry.id)!
        if (lastAssistantByTurn.get(turn) === entry.id) {
          out.push(entry)
        }
      }
    }
    return out
  }

  /** Copyable entries ordered newest-first (for pickers and default selection). */
  listNewestFirst(spans?: readonly StreamSpan[]): CopyHistoryEntry[] {
    return this.listTargets(spans).toReversed()
  }

  /** Latest final assistant output across the session, if any. */
  latestOutput(spans?: readonly StreamSpan[]): CopyHistoryEntry | undefined {
    const targets = this.listTargets(spans)
    for (let i = targets.length - 1; i >= 0; i--) {
      const entry = targets[i]!
      if (entry.kind === "assistant") return entry
    }
    return undefined
  }

  get size(): number {
    return this.#entries.length
  }

  clear(): void {
    this.#next = 1
    this.#turn = 0
    this.#entries = []
    this.#byId.clear()
    this.#byKey.clear()
    this.#keyById.clear()
    this.touch()
  }
}

export function copyEntryKindLabel(kind: CopyEntryKind): "input" | "output" {
  return kind === "assistant" ? "output" : "input"
}

export function formatCopyEntryLabel(entry: CopyHistoryEntry): string {
  const icon = entry.kind === "assistant" ? "●" : "❯"
  const collapsed = normalizeCopyText(entry.getText()).replace(/\s+/g, " ").trim()
  const preview =
    collapsed.length > PREVIEW_MAX_CHARS
      ? `${collapsed.slice(0, PREVIEW_MAX_CHARS - 1)}…`
      : collapsed
  return `${icon} ${preview}`
}

export function formatCopyEntryDesc(entry: CopyHistoryEntry): string {
  const text = normalizeCopyText(entry.getText())
  const lines = text.length === 0 ? 0 : text.split("\n").length
  const lineUnit = lines === 1 ? "line" : "lines"
  const charUnit = text.length === 1 ? "char" : "chars"
  return `${copyEntryKindLabel(entry.kind)} · ${lines} ${lineUnit} · ${text.length} ${charUnit}`
}
