import { createEffect, createMemo, createResource, createSignal, onMount, Show, untrack, type JSX } from "solid-js"
import path from "path"
import type { SessionInfo } from "@opencode/client"
import { Project } from "@opencode/schema/project"
import { TextAttributes, type RGBA } from "@opentui/core"
import { DIALOG_LIST_INSET, useDialog } from "../ui/dialog"
import { DialogSelect, type DialogSelectRef } from "../ui/dialog-select"
import { useRoute } from "../context/route"
import { useData } from "../context/data"
import { Keymap } from "../context/keymap"
import { Locale } from "../util/locale"
import { useTheme } from "../context/theme"
import { useClient } from "../context/client"
import { useLocal } from "../context/local"
import { createDebouncedSignal } from "../util/signal"
import { useToast } from "../ui/toast"
import { DialogSessionRename } from "./dialog-session-rename"
import { Spinner } from "./spinner"
import { errorMessage } from "../util/error"
import { useSessionTabs } from "../context/session-tabs"
import { useStorage } from "../context/storage"
import { useConfig, useNewDesigns } from "../config"
import { parseSessionID } from "@opencode/util/session-mention"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { projectName } from "../util/project"
import { useLocation } from "../context/location"
import { tint } from "../theme/color"

let lastOpenedSessionID: string | undefined

export function resetLastOpenedSessionID() {
  lastOpenedSessionID = undefined
}
const SESSION_DIRECTORY_COLLATOR = new Intl.Collator("en", { numeric: true, sensitivity: "base" })

export function compareSessionDirectories(a: string, b: string) {
  if (a === "Pinned") return -1
  if (b === "Pinned") return 1
  const result = SESSION_DIRECTORY_COLLATOR.compare(a, b)
  if (result !== 0) return result
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

export function DialogSessionList() {
  const dialog = useDialog()
  const route = useRoute()
  const data = useData()
  const theme = useTheme().surface("dialog")
  const client = useClient()
  const local = useLocal()
  const sessionTabs = useSessionTabs()
  const config = useConfig().data
  const newDesigns = useNewDesigns()
  const toast = useToast()
  const activeLocation = useLocation()
  const [filter, setFilter] = createSignal("")
  const shortcuts = Keymap.useShortcuts()
  const [search, setSearch] = createDebouncedSignal("", 150)
  const [toDelete, setToDelete] = createSignal<string>()
  const [prefs, updatePrefs] = useStorage().store("session-list", {
    initial: { allProjects: config.tabs?.scope !== "cwd" },
  })
  const allProjects = () => prefs.allProjects
  const pickerLocation = () =>
    (route.data.type === "session" ? data.session.get(route.data.sessionID)?.location : undefined) ??
    activeLocation.ref ??
    data.location.default()

  const [searchResults, { mutate: setSearchResults }] = createResource(
    () => ({
      query: search().trim(),
      allProjects: allProjects(),
      location: pickerLocation(),
    }),
    async ({ query, allProjects, location }) => {
      try {
        if (!data.location.info(location)) await data.location.sync(location)
        const current = data.location.info(location)
        if (!current) throw new Error("Location unavailable")
        const exactID = parseSessionID(query)
        const [listed, exact] = await Promise.all([
          client.api.session.list({
            ...(allProjects
              ? {}
              : current.project.id === Project.ID.global
                ? { directory: current.directory }
                : {
                    project: current.project.id,
                    subpath: path.relative(current.project.directory, current.directory).replaceAll("\\", "/"),
                  }),
            ...(query ? { search: query } : {}),
            limit: 50,
            order: "desc",
            parentID: null,
            archived: false,
          }),
          exactID
            ? client.api.session
                .get({ sessionID: exactID })
                .then((session) => (session.id === exactID ? session : undefined))
                .catch(() => undefined)
            : Promise.resolve(undefined),
        ])
        const sessions = exact ? [exact, ...listed.data.filter((session) => session.id !== exact.id)] : listed.data
        return { query, allProjects, sessions, error: undefined }
      } catch (error) {
        // A transient transport failure must degrade search, not crash the TUI
        // through the root ErrorBoundary when the errored resource is read.
        return { query, allProjects, sessions: [] as SessionInfo[], error }
      }
    },
  )

  const currentSessionID = createMemo(() => (route.data.type === "session" ? route.data.sessionID : undefined))
  const localSessions = createMemo(() => {
    const raw = filter().trim()
    const query = raw.toLowerCase()
    const exactID = parseSessionID(raw)
    if (exactID) {
      const exact = data.session.get(exactID)
      if (exact) return [exact]
    }
    const current = data.location.info(pickerLocation())
    const sessions = data.session
      .list()
      .filter(
        (session) =>
          session.time.archived === undefined &&
          (allProjects() ||
            (session.projectID === current?.project.id && session.location.directory === current.directory)),
      )
    if (!query) return sessions
    return sessions.filter((session) => !session.parentID && matches(session, query))
  })
  const sessions = createMemo(() => {
    const query = filter().trim()
    const local = localSessions()
    if (query !== search().trim()) return searchResults.latest?.sessions ?? local
    if (searchResults.loading) return searchResults.latest?.sessions ?? []
    const result = searchResults()
    if (result?.query !== query || result.allProjects !== allProjects() || result.error) return local
    return result.sessions
  })
  const searchState = createMemo(() => {
    const query = filter().trim()
    if (query !== search().trim() || searchResults.loading)
      return { message: query ? "Searching sessions…" : "Loading sessions…", error: false }
    const result = searchResults()
    if (result?.query === query && result.error)
      return {
        message: query ? "Could not search sessions. Change the search to try again." : "Could not load sessions.",
        error: true,
      }
    return { message: query ? "No sessions found" : "No sessions available", error: false }
  })

  const quickSwitchHint = createMemo(() => {
    if (sessionTabs.enabled()) return
    const first = shortcuts.get("session.quick_switch.1")
    const last = shortcuts.get("session.quick_switch.9")
    if (!first || !last) return
    return quickSwitchRange(first, last)
  })
  const quickSwitchFooterHints = createMemo(() => {
    const hint = quickSwitchHint()
    return hint && local.session.slots().length > 0 ? [{ title: "switch", label: hint }] : []
  })
  let selectRef: DialogSelectRef<string> | undefined
  const initialFocus = () => lastOpenedSessionID ?? currentSessionID()

  const [restored, setRestored] = createSignal(false)
  createEffect(() => {
    if (restored()) return
    const target = initialFocus()
    if (!target) return
    if (filter().trim()) return void setRestored(true)
    // Pins render before the list loads, so wait for the target itself, until the list is in.
    if (!sessionMap().has(target)) {
      if (!searchResults.loading && searchResults.latest) setRestored(true)
      return
    }
    // With pins the dialog starts on the first one: anywhere else means the user already moved.
    const top = untrack(options)[0]
    const selected = untrack(() => selectRef?.selected?.value)
    if (top?.category !== "Pinned" || selected === undefined || selected === top.value) selectRef?.moveTo(target)
    setRestored(true)
  })

  const currentProjectName = createMemo(() => {
    const current = data.location.info(pickerLocation())
    if (!current) return ""
    const project = data.project.get(current.project.id)
    return projectName(project) ?? ""
  })

  const sessionMap = createMemo(() => {
    const query = filter().trim()
    const exactID = parseSessionID(query)
    const result = new Map(
      sessions()
        .filter((session) => !session.parentID || session.id === exactID)
        .map((session) => [session.id, session]),
    )
    if (sessionTabs.enabled()) return result

    // Pins are global, even when the current directory or page excludes them.
    const search = query.toLowerCase()
    for (const id of local.session.pinned()) {
      if (result.has(id)) continue
      const session = data.session.get(id)
      if (!session || session.parentID || session.time.archived !== undefined) continue
      if (search && !matches(session, search)) continue
      result.set(id, session)
    }
    return result
  })

  const options = createMemo(() => {
    const today = new Date().toDateString()
    const pinned = sessionTabs.enabled() ? [] : local.session.pinned().flatMap((id) => sessionMap().get(id) ?? [])
    const pinnedSet = new Set(pinned.map((session) => session.id))
    const slotByID = new Map(local.session.slots().map((sessionID, index) => [sessionID, index + 1]))

    const option = (session: SessionInfo, category: string) => {
      const directory = session.location.directory
      const project = data.project.get(session.projectID)
      const root = session.subpath ? path.resolve(directory, ...session.subpath.split("/").map(() => "..")) : directory
      const relative = path.relative(project?.canonical ?? root, root)
      const relativePath =
        relative.startsWith("..") || path.isAbsolute(relative)
          ? Locale.truncate(path.basename(relative), 25)
          : undefined
      const updated = new Date(session.time.updated).toDateString()
      const dateLabel = updated === today ? "Today" : updated.slice(4, 10)
      const slot = sessionTabs.enabled() ? undefined : slotByID.get(session.id)
      const deleting = toDelete() === session.id
      const tabStatus = sessionTabs.status(session.id)
      const attention = tabStatus.attention
      const isRunning =
        tabStatus.busy ||
        data.session.status(session.id) === "running" ||
        data.session.family(session.id).some((id) => data.session.status(id) === "running")
      const sessionOutcome = data.session.get(session.id)?.outcome
      const isFailed = tabStatus.unread === "error" || sessionOutcome === "failed"

      const age = Date.now() - session.time.updated
      const heat = (c: RGBA) =>
        age < 5 * 60_000 ? c : age < 60 * 60_000 ? tint(theme.background.base, c, 0.55) : theme.text.muted

      let statusInfo: { label: string; icon?: string; color: RGBA } | undefined
      if (attention) {
        statusInfo = {
          label: attention === "permission" ? "Needs input" : "Waiting",
          icon: attention === "permission" ? "!" : "?",
          color: heat(theme.text.feedback.warning.base),
        }
      } else if (isRunning) {
        statusInfo = {
          label: "Working",
          icon: undefined,
          color: theme.text.action.primary.base,
        }
      } else if (isFailed) {
        statusInfo = {
          label: "Interrupted",
          icon: "✕",
          color: theme.text.muted,
        }
      } else if (age < 30 * 60_000) {
        statusInfo = {
          label: "Done",
          icon: "✓",
          color: heat(theme.text.feedback.success.base),
        }
      }

      const footer = statusInfo ? (
        <>
          <span style={{ fg: statusInfo.color }}>{statusInfo.label}</span>
          <span style={{ fg: theme.text.muted }}>{` · ${dateLabel}`}</span>
        </>
      ) : relativePath ? (
        `${relativePath} · ${dateLabel}`
      ) : (
        dateLabel
      )

      return {
        title: deleting
          ? `Press ${shortcuts.get("session.delete")} again to confirm`
          : withTimestampedFallback(session),
        value: session.id,
        category,
        footer,
        bg: deleting ? theme.background.action.destructive.focused : undefined,
        fg: deleting ? theme.text.action.destructive.focused : undefined,
        gutter: sessionStatusGutter(
          theme,
          attention,
          isRunning,
          // O número do atalho vale mais que o ícone passivo: o rodapé da linha já traz o status.
          statusInfo?.icon && slot === undefined ? { icon: statusInfo.icon, color: statusInfo.color } : undefined,
          slot === undefined ? undefined : () => <text fg={theme.hue.accent[200]}>{slot}</text>,
        ),
      }
    }

    const remaining = Array.from(sessionMap().values())
      .filter((session) => !pinnedSet.has(session.id))
      .map((session) => option(session, session.location.directory))

    return [...pinned.map((session) => option(session, "Pinned")), ...remaining]
  })

  onMount(() => dialog.setSize("large"))

  return (
    <DialogSelect
      ref={(ref) => (selectRef = ref)}
      title="Sessions"
      titleView={
        <box flexDirection="row">
          <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
            Sessions
          </text>
          <Show when={!allProjects() && currentProjectName()}>
            <text fg={theme.text.muted}> for {currentProjectName()}</text>
          </Show>
        </box>
      }
      searchInTitle
      titlePlaceholder={
        !allProjects() && currentProjectName() ? `Search sessions in ${currentProjectName()}` : "Search sessions"
      }
      options={options()}
      categorySort={compareSessionDirectories}
      fullHeight={true}
      scrollbarVisible={true}
      preserveSelection={true}
      skipFilter={true}
      current={currentSessionID()}
      focusTarget={initialFocus()}
      onFilter={(query) => {
        setFilter(query)
        setSearch(query)
      }}
      bindings={[
        {
          bind: "ctrl+a",
          title: allProjects() ? "Show current directory sessions" : "Show all project sessions",
          group: "Dialog",
          run: () => {
            void updatePrefs((draft) => {
              draft.allProjects = !draft.allProjects
            }).catch(() => {})
          },
        },
        {
          bind: "right",
          title: "Open session",
          group: "Dialog",
          run: () => {
            const filter = selectRef?.filter ?? ""
            if (filter !== "") return
            const current = selectRef?.selected
            if (current) {
              lastOpenedSessionID = current.value
              const selected = sessionMap().get(current.value)
              if (selected) activeLocation.set(selected.location)
              route.navigate({ type: "session", sessionID: current.value })
              dialog.clear()
            }
          },
        },
      ]}
      emptyView={
        <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
          <text fg={searchState().error ? theme.text.feedback.error.base : theme.text.muted}>
            {searchState().message}
          </text>
        </box>
      }
      noMatchView={
        <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
          <text fg={searchState().error ? theme.text.feedback.error.base : theme.text.muted}>
            {searchState().message}
          </text>
        </box>
      }
      onMove={() => setToDelete(undefined)}
      onSelect={(option) => {
        lastOpenedSessionID = option.value
        const selected = sessionMap().get(option.value)
        if (selected) activeLocation.set(selected.location)
        route.navigate({ type: "session", sessionID: option.value })
        dialog.clear()
      }}
      actions={[
        {
          command: "session.pin.toggle",
          title: "pin/unpin",
          hidden: sessionTabs.enabled(),
          onTrigger: (option) => local.session.togglePin(option.value),
        },
        {
          command: "session.delete",
          title: "delete",
          onTrigger: (option: { value: string }) => {
            if (toDelete() !== option.value) {
              setToDelete(option.value)
              return
            }
            if (lastOpenedSessionID === option.value) lastOpenedSessionID = undefined
            void client.api.session
              .remove({ sessionID: option.value })
              .then(() => {
                setSearchResults((result) =>
                  result
                    ? { ...result, sessions: result.sessions.filter((session) => session.id !== option.value) }
                    : result,
                )
              })
              .catch((error) => {
                setToDelete(undefined)
                toast.show({
                  message: `Failed to delete session: ${errorMessage(error)}`,
                  variant: "error",
                  duration: 5000,
                })
              })
          },
        },
        {
          command: "session.rename",
          title: "rename",
          onTrigger: (option: { value: string }) => {
            // The row title may be the delete confirmation prompt, so prefill from the session itself.
            const session = sessionMap().get(option.value)
            DialogSessionRename.show(dialog, option.value, session && withTimestampedFallback(session))
          },
        },
      ]}
      footerHints={[
        { title: "open", label: "→" },
        ...(newDesigns() ? [] : quickSwitchFooterHints()),
        { title: allProjects() ? "current directory" : "all projects", label: "ctrl+a", side: "right" },
      ]}
    />
  )
}

function matches(session: SessionInfo, query: string) {
  return withTimestampedFallback(session).toLowerCase().includes(query) || session.id.toLowerCase().includes(query)
}

function quickSwitchRange(first: string, last: string) {
  const prefix = first.slice(0, -1)
  if (first.endsWith("1") && last === `${prefix}9`) return `${prefix}1-9`
  return `${first} through ${last}`
}

export function sessionStatusGutter(
  theme: ReturnType<ReturnType<typeof useTheme>["surface"]>,
  attention: "permission" | "question" | false,
  running: boolean,
  statusIcon?: { icon: string; color: RGBA } | (() => JSX.Element),
  fallback?: () => JSX.Element,
) {
  if (attention) {
    const icon = attention === "permission" ? "!" : "?"
    const color =
      typeof statusIcon === "object" && statusIcon !== null && "color" in statusIcon
        ? statusIcon.color
        : theme.text.feedback.warning.base
    return (fg: RGBA) => (
      <text fg={fg === theme.text.action.primary.focused ? fg : color} attributes={TextAttributes.BOLD}>
        {icon}
      </text>
    )
  }
  if (running) return (color: RGBA) => <Spinner color={color} />
  if (typeof statusIcon === "object" && statusIcon !== null && "icon" in statusIcon) {
    return (fg: RGBA) => (
      <text fg={fg === theme.text.action.primary.focused ? fg : statusIcon.color}>{statusIcon.icon}</text>
    )
  }
  const effectiveFallback = typeof statusIcon === "function" ? statusIcon : fallback
  return effectiveFallback
}
