import { describe, expect, test } from "bun:test"
import { createStashArm, type StashGesture } from "../../src/prompt/stash-arm"

describe("createStashArm", () => {
  test("arms on the first press and clears on timeout", () => {
    let state: StashGesture | null = null
    let expired: (() => void) | undefined
    const arm = createStashArm({
      current: () => state,
      set: (value) => (state = value),
      schedule: (callback) => {
        expired = callback
        return () => {}
      },
    })

    expect(arm.press("esc")).toBe(false)
    expect(state as string | null).toBe("esc")

    expired?.()
    expect(state).toBeNull()
  })

  test("confirms on the second press of the same gesture", () => {
    let state: StashGesture | null = null
    const arm = createStashArm({
      current: () => state,
      set: (value) => (state = value),
      schedule: () => () => {},
    })

    expect(arm.press("left")).toBe(false)
    expect(state as string | null).toBe("left")
    expect(arm.press("left")).toBe(true)
    expect(state).toBeNull()
  })

  test("swapping gestures re-arms the new gesture without confirming", () => {
    let state: StashGesture | null = null
    const arm = createStashArm({
      current: () => state,
      set: (value) => (state = value),
      schedule: () => () => {},
    })

    expect(arm.press("esc")).toBe(false)
    expect(state as string | null).toBe("esc")
    expect(arm.press("left")).toBe(false)
    expect(state as string | null).toBe("left")
  })
})
