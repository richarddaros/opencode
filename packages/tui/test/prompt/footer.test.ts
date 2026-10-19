import { describe, expect, test } from "bun:test"
import { promptHistoryBadgeLabel, resolvePromptFooterState } from "../../src/prompt/footer"

describe("resolvePromptFooterState", () => {
  test("returns stash notice when gesture is armed", () => {
    expect(
      resolvePromptFooterState({
        status: "idle",
        stashArm: "esc",
        historyBadge: null,
      }),
    ).toEqual({ type: "stash", gesture: "esc" })
  })

  test("returns history badge when present", () => {
    expect(
      resolvePromptFooterState({
        status: "idle",
        stashArm: null,
        historyBadge: { text: "hello", scope: "current", origin: "submit" },
      }),
    ).toEqual({
      type: "history",
      badge: { text: "hello", scope: "current", origin: "submit" },
    })
  })

  test("busy status wraps armed notice", () => {
    expect(
      resolvePromptFooterState({
        status: "running",
        stashArm: "esc",
        historyBadge: null,
      }),
    ).toEqual({
      type: "busy",
      notice: { type: "stash", gesture: "esc" },
    })
  })
})

describe("promptHistoryBadgeLabel", () => {
  test("labels scopes correctly", () => {
    expect(promptHistoryBadgeLabel("current")).toBe("this session")
    expect(promptHistoryBadgeLabel("other")).toBe("other session")
    expect(promptHistoryBadgeLabel("history")).toBe("history")
  })
})
