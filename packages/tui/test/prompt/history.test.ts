import { describe, expect, test } from "bun:test"
import { measureEditText } from "@opentui/core"
import {
  appendPrompt,
  createPromptHistoryEntry,
  historyEntryScope,
  isDuplicateEntry,
  MAX_HISTORY_ENTRIES,
  orderHistoryForSession,
  parsePromptHistory,
  shouldRetainClearedPrompt,
  removePrompt,
  type PromptInfo,
} from "../../src/prompt/history"

const entry = (text: string, files: PromptInfo["files"] = []): PromptInfo => ({
  text,
  files,
  agents: [],
  pasted: [],
})

describe("prompt history", () => {
  test("recovers valid JSONL entries around corruption", () => {
    const control = entry("a\u001b[31mb\fc\0d\r\n")
    expect(parsePromptHistory(`${JSON.stringify(control)}\nnot-json\n${JSON.stringify(entry("two"))}\n`)).toEqual([
      control,
      entry("two"),
    ])
  })

  test("ignores the legacy parts shape", () => {
    expect(parsePromptHistory(JSON.stringify({ input: "old", parts: [] }))).toEqual([])
  })

  test("retains only the newest entries", () => {
    const input = Array.from({ length: MAX_HISTORY_ENTRIES + 5 }, (_, index) =>
      JSON.stringify(entry(String(index))),
    ).join("\n")
    const result = parsePromptHistory(input)
    expect(result).toHaveLength(MAX_HISTORY_ENTRIES)
    expect(result[0]?.text).toBe("5")
  })

  test("dedupes only identical consecutive entries", () => {
    expect(isDuplicateEntry(undefined, entry("hello"))).toBe(false)
    expect(isDuplicateEntry(entry("hello"), entry("hello"))).toBe(true)
    expect(isDuplicateEntry(entry("foo"), entry("bar"))).toBe(false)
    expect(isDuplicateEntry({ ...entry("ls"), mode: "normal" }, { ...entry("ls"), mode: "shell" })).toBe(false)
  })

  test("does not dedupe entries with different attachments", () => {
    const a = entry("describe this", [{ name: "a.png", uri: "data:image/png;base64,AAA" }])
    const b = entry("describe this", [{ name: "b.png", uri: "data:image/png;base64,BBB" }])
    expect(isDuplicateEntry(a, b)).toBe(false)
  })

  test("preserves duplicate attachment mentions for prompt restoration", () => {
    const value = entry("[Image 1] [Image 1]", [
      {
        name: "clipboard",
        uri: "data:image/png;base64,AAA",
        mention: { start: 0, end: 9, text: "[Image 1]" },
      },
      {
        name: "clipboard",
        uri: "data:image/png;base64,AAA",
        mention: { start: 10, end: 19, text: "[Image 1]" },
      },
    ])

    expect(parsePromptHistory(JSON.stringify(value))).toEqual([value])
  })

  test.each(["wcwidth", "unicode"] as const)("appends a prompt and shifts ranges by the %s offset", (widthMethod) => {
    const output = appendPrompt(
      { ...entry("日本👨‍👩‍👧\t\f"), pasted: [{ text: "long", source: { start: 0, end: 4, text: "日本" } }] },
      {
        ...entry("@a.ts [Pasted]", [{ uri: "file:///a.ts", mention: { start: 0, end: 5, text: "@a.ts" } }]),
        agents: [{ name: "build" }],
        pasted: [{ text: "more", source: { start: 6, end: 14, text: "[Pasted]" } }],
      },
      widthMethod,
    )

    const offset = measureEditText("日本👨‍👩‍👧\t\f\n\n", { widthMethod })
    expect(output).toEqual({
      text: "日本👨‍👩‍👧\t\f\n\n@a.ts [Pasted]",
      files: [{ uri: "file:///a.ts", mention: { start: offset, end: offset + 5, text: "@a.ts" } }],
      agents: [{ name: "build", mention: undefined }],
      skills: [],
      pasted: [
        { text: "long", source: { start: 0, end: 4, text: "日本" } },
        { text: "more", source: { start: offset + 6, end: offset + 14, text: "[Pasted]" } },
      ],
    })
    expect(appendPrompt(entry(""), entry("next"), widthMethod).text).toBe("next")
  })

  test("retains meaningful ctrl+c clears without filling history with short input", () => {
    expect(shouldRetainClearedPrompt(entry("short"))).toBe(false)
    expect(shouldRetainClearedPrompt(entry("x".repeat(20)))).toBe(true)
    expect(
      shouldRetainClearedPrompt(
        entry("", [{ name: "a.png", uri: "data:image/png;base64,AAA" }]),
      ),
    ).toBe(true)
  })

  test("tags a Home submission with the effective newly-created session ID", () => {
    expect(
      createPromptHistoryEntry(entry("first prompt"), {
        mode: "normal",
        sessionID: "ses_created",
        origin: "submit",
      }),
    ).toEqual({
      ...entry("first prompt"),
      mode: "normal",
      sessionID: "ses_created",
      origin: "submit",
    })
  })

  test("labels legacy entries without session metadata neutrally", () => {
    expect(historyEntryScope(entry("legacy"), "ses_1")).toBe("history")
    expect(historyEntryScope({ ...entry("own"), sessionID: "ses_1" }, "ses_1")).toBe("current")
    expect(historyEntryScope({ ...entry("other"), sessionID: "ses_2" }, "ses_1")).toBe("other")
  })

  test.each(["wcwidth", "unicode"] as const)(
    "removes an appended prompt but keeps text typed after it",
    (widthMethod) => {
      const first = {
        ...entry("@a.ts keep", [{ uri: "file:///a.ts", mention: { start: 0, end: 5, text: "@a.ts" } }]),
        skills: [],
      }
      const removed = entry("undo", [{ uri: "file:///b.ts", mention: { start: 0, end: 4, text: "undo" } }])
      const appended = appendPrompt(first, removed, widthMethod)
      const at = first.text.length + 2

      expect(removePrompt(appended, removed, at, widthMethod)).toEqual(first)
      expect(removePrompt({ ...appended, text: appended.text + " tail" }, removed, at, widthMethod).text).toBe(
        first.text + "\n\n tail",
      )
      expect(removePrompt({ ...entry("undo tail"), files: [] }, entry("undo", []), 0, widthMethod).text).toBe(" tail")
    },
  )
})

describe("orderHistoryForSession", () => {
  const a: PromptInfo = { ...entry("a oldest"), sessionID: "ses_1", origin: "submit" }
  const b: PromptInfo = { ...entry("b other"), sessionID: "ses_2", origin: "submit" }
  const c: PromptInfo = { ...entry("c newest own"), sessionID: "ses_1", origin: "stash" }
  const d: PromptInfo = entry("d untagged")
  const history = [a, b, c, d]

  test("puts the given session first, newest first within each group", () => {
    expect(orderHistoryForSession(history, "ses_1")).toEqual([c, a, d, b])
  })

  test("untagged entries never match the session", () => {
    expect(orderHistoryForSession(history, "ses_2")).toEqual([b, d, c, a])
  })

  test("without a session keeps global newest-first order", () => {
    expect(orderHistoryForSession(history)).toEqual([d, c, b, a])
    expect(orderHistoryForSession(history, undefined)).toEqual([d, c, b, a])
  })

  test("unknown session falls back to global order", () => {
    expect(orderHistoryForSession(history, "ses_unknown")).toEqual([d, c, b, a])
  })

  test("does not mutate the input", () => {
    orderHistoryForSession(history, "ses_1")
    expect(history).toEqual([a, b, c, d])
  })
})
