import { describe, expect, test } from "bun:test"
import {
  appendPrompt,
  createPromptHistoryEntry,
  historyEntryScope,
  isDuplicateEntry,
  MAX_HISTORY_ENTRIES,
  orderHistoryForSession,
  parsePromptHistory,
  shouldRetainClearedPrompt,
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
    expect(parsePromptHistory(`${JSON.stringify(entry("one"))}\nnot-json\n${JSON.stringify(entry("two"))}\n`)).toEqual([
      entry("one"),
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

  test("appends a prompt on a new line and shifts its ranges by display width", () => {
    const output = appendPrompt(
      { ...entry("日本"), pasted: [{ text: "long", source: { start: 0, end: 4, text: "日本" } }] },
      {
        ...entry("@a.ts [Pasted]", [{ uri: "file:///a.ts", mention: { start: 0, end: 5, text: "@a.ts" } }]),
        agents: [{ name: "build" }],
        pasted: [{ text: "more", source: { start: 6, end: 14, text: "[Pasted]" } }],
      },
    )

    expect(output).toEqual({
      text: "日本\n\n@a.ts [Pasted]",
      files: [{ uri: "file:///a.ts", mention: { start: 6, end: 11, text: "@a.ts" } }],
      agents: [{ name: "build", mention: undefined }],
      skills: [],
      pasted: [
        { text: "long", source: { start: 0, end: 4, text: "日本" } },
        { text: "more", source: { start: 12, end: 20, text: "[Pasted]" } },
      ],
    })
    expect(appendPrompt(entry(""), entry("next")).text).toBe("next")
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
