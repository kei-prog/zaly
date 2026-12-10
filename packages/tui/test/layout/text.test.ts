import { stripAnsi, stringWidth } from "@zaly/shared/ansi"
import { describe, expect, test } from "vitest"
import { createCtx } from "../../src/core/ctx.ts"
import { calcLayout, formatLines, formatText } from "../../src/layout/text.ts"

const lines = ["a", "b", "c", "d", "e"]

describe("formatLines", () => {
  test("positive limits select the head with an omission marker below", () => {
    expect(formatLines(lines, { limit: 2 })).toEqual(["a", "b", "+3 more lines"])
  })

  test("negative limits select the tail with an omission marker above", () => {
    expect(formatLines(lines.join("\n"), { limit: -2 })).toEqual(["+3 more lines", "d", "e"])
  })

  test("offset is applied before selecting either end", () => {
    expect(formatLines(lines, { offset: 2, limit: 2 })).toEqual(["c", "d", "+3 more lines"])
    expect(formatLines(lines, { offset: 3, limit: -4 })).toEqual(["+3 more lines", "d", "e"])
    expect(formatLines(lines, { offset: 4, limit: -2, more: false })).toEqual(["e"])
  })

  test("omitted and oversized limits include every available line", () => {
    expect(formatLines(lines)).toEqual(lines)
    expect(formatLines(lines, { limit: -20 })).toEqual(lines)
    expect(formatLines(lines, { limit: 20 })).toEqual(lines)
    expect(formatLines([], { limit: -2 })).toEqual([])
  })

  test("tail numbering uses original line positions and supports an explicit number offset", () => {
    expect(formatLines(lines, { limit: -2, numbered: true })).toEqual([
      "… │ +3 more lines",
      "4 │ d",
      "5 │ e",
    ])
    expect(formatLines(lines, { limit: -2, numbered: true, numberOffset: 10 })).toEqual([
      " … │ +3 more lines",
      "10 │ d",
      "11 │ e",
    ])
  })

  test("the omission marker can be hidden or customized", () => {
    expect(formatLines(lines, { limit: -2, more: false })).toEqual(["d", "e"])
    expect(formatLines(lines, { limit: -4 })).toEqual(["+1 more line", "b", "c", "d", "e"])
    expect(formatLines(lines, { limit: -2, more: (count) => `${count} earlier` })).toEqual([
      "3 earlier",
      "d",
      "e",
    ])
  })

  test("formats only selected lines, retaining ANSI and display-width truncation", () => {
    const ctx = createCtx()
    const result = formatLines(["unused", "\t中abcdef"], {
      limit: -1,
      maxLineLength: 8,
      style: ctx.style.muted,
    })
    expect(result.map((line) => stripAnsi(line))).toEqual(["+1 more line", "    中a…"])
    expect(stringWidth(result[1])).toBe(8)
    const selected = ["unused", "last"]
    Object.defineProperty(selected, 0, {
      get: () => {
        throw new Error("Unselected line was visited")
      },
    })
    expect(formatLines(selected, { limit: -1, more: false })).toEqual(["last"])
  })
})

describe("calcLayout", () => {
  test("computes word minWidth for ASCII text", () => {
    expect(calcLayout("hello world")).toEqual({ minWidth: 5, width: 11 })
    expect(calcLayout("a superlongword b")).toEqual({ minWidth: 13, width: 17 })
  })

  test("treats CJK wide graphemes as individually breakable while preserving inline ASCII runs", () => {
    expect(calcLayout("日本語の長い文章でスペースがない")).toEqual({ minWidth: 2, width: 32 })
    expect(calcLayout("先読みなし（InAppTabsPanel.tsx）")).toEqual({ minWidth: 18, width: 32 })
    expect(calcLayout("\x1b[38;2;255;158;100m日本語テスト\x1b[0m")).toEqual({
      minWidth: 2,
      width: 12,
    })
  })
})

describe("formatText wrapBg", () => {
  test("does not paint bogus gray background when wrapping foreground truecolor rgb(_, _, 100)", () => {
    const line = `\x1b[38;2;255;158;100m${"─".repeat(30)}\x1b[0m`
    const rows = formatText(line, { width: 10, wrapBg: true })
    expect(rows.length).toBeGreaterThan(1)
    expect(rows.some((r) => r.includes("\x1b[100m"))).toBe(false)
  })

  test("extends background color on wrapped wide-char lines", () => {
    const line = "\x1b[48;2;36;41;59mとても長い日本語の見出し\x1b[0m"
    const rows = formatText(line, { width: 10, wrapBg: true })
    expect(rows.length).toBeGreaterThan(1)
    expect(rows.every((r) => stringWidth(r) === 10)).toBe(true)
    expect(rows.every((r) => r.includes("48;2;36;41;59"))).toBe(true)
  })
})
