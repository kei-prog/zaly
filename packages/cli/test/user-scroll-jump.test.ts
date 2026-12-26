import type { Message } from "@zaly/ai"
import type { RendererOptions } from "@zaly/tui"
import type { App } from "../src/app/app.ts"

import { WidgetCollection } from "@zaly/plugin/widgets"
import { stripAnsi } from "@zaly/shared/ansi"
import { createRenderer } from "@zaly/tui"
import { input } from "@zaly/tui/widgets/input"
import { EventEmitter } from "node:events"
import { expect, test } from "vitest"
import { appActions } from "../src/app/actions.ts"
import { messageWidgets } from "../src/app/message.ts"

class TestReader extends EventEmitter {
  readonly isTTY = false
  send(seq: string): void {
    this.emit("data", Buffer.from(seq))
  }
}

class TestWriter {
  columns: number
  rows: number
  readonly isTTY = true
  constructor(columns = 60, rows = 12) {
    this.columns = columns
    this.rows = rows
  }
  write(): boolean {
    return true
  }
}

test("alt-u / alt-d jump between user messages aligned at the top of the viewport", async () => {
  const stdin = new TestReader()
  const stdout = new TestWriter(60, 12)
  const renderer = await createRenderer({
    hookSignals: false,
    stdin: stdin as unknown as RendererOptions["stdin"],
    stdout: stdout as unknown as RendererOptions["stdout"],
  })
  const app = {
    $: { ui: { viewCycle: ["preview"], views: { preview: { mode: "preview" } } } },
    ctx: { widgets: new WidgetCollection() },
    getMode: () => "preview" as const,
    renderer,
    state: { view: "preview", views: { preview: { mode: "preview" } } },
  } as unknown as App

  // Mount and focus a real Input in the footer, matching live Zaly composer focus.
  const composer = renderer.ui.add(() => input({ value: "" }))
  renderer.actions.register(appActions({ app }))
  renderer.start()
  composer.focus()

  try {
    const messages: Message[] = [
      { content: "FIRST PROMPT", role: "user" },
      {
        content: Array.from({ length: 12 }, (_, i) => `reply-1 line ${i + 1}`).join("\n\n"),
        role: "assistant",
      },
      { content: "SECOND PROMPT", role: "user" },
      {
        content: Array.from({ length: 12 }, (_, i) => `reply-2 line ${i + 1}`).join("\n\n"),
        role: "assistant",
      },
    ]

    for (const entry of messageWidgets(messages, app)) {
      for (const make of entry.widgets) renderer.stream.append(make)
    }
    await renderer.render()
    await renderer.stream.waitIdle()

    // Press Alt+U -> lazily materializes and jumps to SECOND PROMPT bubble top (highlight padding on row 0, prompt on row 1)
    stdin.send("\x1bu")
    await new Promise((r) => setTimeout(r, 200))
    await renderer.render()
    expect(composer.text).toBe("")
    expect(stripAnsi(renderer.stream.rows[1] ?? "")).toContain("❯")
    expect(stripAnsi(renderer.stream.rows[1] ?? "")).toContain("SECOND PROMPT")

    // Press Alt+U again -> lazily materializes and jumps to FIRST PROMPT bubble top
    stdin.send("\x1bu")
    await new Promise((r) => setTimeout(r, 200))
    await renderer.render()
    expect(stripAnsi(renderer.stream.rows[1] ?? "")).toContain("❯")
    expect(stripAnsi(renderer.stream.rows[1] ?? "")).toContain("FIRST PROMPT")

    expect(renderer.stream.getMarks("user")).toHaveLength(2)

    // Press Alt+D -> jumps forward to SECOND PROMPT bubble top
    stdin.send("\x1bd")
    await new Promise((r) => setTimeout(r, 200))
    await renderer.render()
    expect(stripAnsi(renderer.stream.rows[1] ?? "")).toContain("❯")
    expect(stripAnsi(renderer.stream.rows[1] ?? "")).toContain("SECOND PROMPT")

    // Press Alt+D again -> returns to live bottom
    stdin.send("\x1bd")
    await new Promise((r) => setTimeout(r, 200))
    await renderer.render()
    expect(stripAnsi(renderer.stream.rows.join("\n"))).toContain("reply-2 line 12")
    expect(composer.text).toBe("")
  } finally {
    renderer.stop()
  }
})
