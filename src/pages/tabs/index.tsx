import { Box, HStack, Icon, Kbd, Text, useColorMode } from "@hope-ui/solid"
import {
  createDockview,
  DockviewApi,
  GroupPanelPartInitParameters,
  IContentRenderer,
  IDockviewPanel,
  IWatermarkRenderer,
  themeDark,
  themeLight,
} from "dockview-core"
import {
  BsBoxArrowUpRight,
  BsClockHistory,
  BsLayoutSplit,
  BsTrash,
} from "solid-icons/bs"
import { createEffect, createSignal, For, onCleanup, onMount } from "solid-js"
import { useRouter, useTitle } from "~/hooks"
import { PathJump } from "~/pages/home/PathJump"
import { getMainColor, getSetting } from "~/store"
import {
  bus,
  encodePath,
  joinBase,
  notify,
  pathBase,
  uiStateGet,
  uiStateSet,
} from "~/utils"
import { isMac } from "~/utils/compatibility"
import { isShellMessage, ShellCommand, shellCommandForKey } from "~/utils/embed"
import {
  DEFAULT_WORKSPACE,
  LEGACY_LAYOUT_KEY,
  layoutKey,
  normalizeWorkspace,
  parseWorkspaces,
  tabsPath,
  WORKSPACES_KEY,
} from "~/utils/workspace"
import "./dockview.css"

// Each tab is an iframe of the normal UI (see utils/embed.ts), so tabs keep
// their own state; dockview supplies tabs, splits, drag, resize and the
// serialisable layout. Each workspace (/@tabs?ws=<name>) keeps its own
// layout on the server; two windows on the same workspace: the last save wins,
// and a refresh loads whatever was saved last.

// Names cannot contain ":", so this never collides with a workspace.
const NEW_WORKSPACE = ":new"
const BAR_HEIGHT = 36

type TabParams = { path: string }

const titleOf = (path: string) => pathBase(path) || "/"

class FrameRenderer implements IContentRenderer {
  readonly element = document.createElement("div")
  readonly frame = document.createElement("iframe")
  path = ""
  panelId = ""

  constructor(private readonly frames: Map<string, FrameRenderer>) {
    this.element.style.cssText = "width:100%;height:100%"
    this.frame.style.cssText = "width:100%;height:100%;border:0;display:block"
    this.element.appendChild(this.frame)
  }

  init(p: GroupPanelPartInitParameters) {
    this.panelId = p.api.id
    this.frames.set(this.panelId, this)
    this.navigate((p.params as TabParams).path)
  }

  navigate(path: string) {
    if (path === this.path) return
    this.path = path
    this.frame.src = joinBase(encodePath(path, true))
  }

  dispose() {
    this.frames.delete(this.panelId)
  }
}

const Tabs = () => {
  const { searchParams } = useRouter()
  const ws = normalizeWorkspace(searchParams["ws"] ?? "") ?? DEFAULT_WORKSPACE
  const LAYOUT_KEY = layoutKey(ws)
  useTitle(() => `Tabs · ${ws} | ${getSetting("site_title")}`)
  const [workspaces, setWorkspaces] = createSignal([ws])
  const { colorMode } = useColorMode()
  const frames = new Map<string, FrameRenderer>()
  let host!: HTMLDivElement
  let api: DockviewApi | undefined
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  let nextId = Date.now()
  // What the server holds for this workspace as far as this window knows;
  // an unchanged layout is not written back, so an idle window never
  // overwrites another window's newer save.
  let lastSaved: string | undefined

  // The layout lives on the server per user and workspace (so it survives
  // restarts and follows the user to other browsers) and in localStorage as a
  // fallback.
  const writeLayout = (keepalive = false) => {
    if (!api) return
    const value = JSON.stringify(api.toJSON())
    if (value === lastSaved) return
    lastSaved = value
    try {
      localStorage.setItem(LAYOUT_KEY, value)
    } catch {}
    uiStateSet(LAYOUT_KEY, value, keepalive).catch(() => {})
  }
  const save = () => {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = undefined
      writeLayout()
    }, 500)
  }
  const flush = () => {
    if (saveTimer === undefined) return
    clearTimeout(saveTimer)
    saveTimer = undefined
    writeLayout(true)
  }
  const onHide = () => {
    if (document.visibilityState === "hidden") flush()
  }

  const copyPath = async (path: string) => {
    try {
      await navigator.clipboard.writeText(path)
    } catch {
      const ta = document.createElement("textarea")
      ta.value = path
      document.body.appendChild(ta)
      ta.select()
      document.execCommand("copy")
      ta.remove()
    }
    notify.success(`Copied ${path}`)
  }
  /** Right-click on a tab copies the path it shows. With the mounts mirroring
   * the real directories this is the absolute path on disk. */
  const onContextMenu = (e: MouseEvent) => {
    const tab = (e.target as Element | null)?.closest?.(".dv-tab")
    if (!tab || !api) return
    const panel = api.panels.find((p) => tab.contains(p.view.tab.element))
    const path = (panel?.params as TabParams | undefined)?.path
    if (!path) return
    e.preventDefault()
    copyPath(path)
  }

  const frameOf = (panel?: IDockviewPanel) =>
    panel ? frames.get(panel.id) : undefined

  /** VSCode-like: open in a new tab (or focus the tab already showing it);
   * `replace` reuses the active tab instead. */
  const open = (path: string, replace = false) => {
    if (!api) return
    const active = api.activePanel
    if (replace && active) {
      frameOf(active)?.navigate(path)
      active.api.updateParameters({ path })
      active.api.setTitle(titleOf(path))
      save()
      return
    }
    const existing = api.panels.find(
      (p) => (p.params as TabParams | undefined)?.path === path,
    )
    if (existing) {
      existing.api.setActive()
      return
    }
    api.addPanel<TabParams>({
      id: `tab-${nextId++}`,
      component: "frame",
      title: titleOf(path),
      params: { path },
      position: active
        ? { referencePanel: active, direction: "within" }
        : undefined,
    })
  }

  /** Copy the active tab, next to it ("within") or into a split. */
  const duplicate = (direction: "within" | "right" = "within") => {
    const active = api?.activePanel
    if (!api || !active) return
    const path = (active.params as TabParams).path
    api.addPanel<TabParams>({
      id: `tab-${nextId++}`,
      component: "frame",
      title: titleOf(path),
      params: { path },
      position: { referencePanel: active, direction },
    })
  }
  const split = () => duplicate("right")

  // Where the next palette pick goes; Alt+Enter in the palette flips it.
  let paletteReplaces = false
  const openPalette = (replace: boolean) => {
    paletteReplaces = replace
    bus.emit("tool", "path_jump")
  }

  const popOut = () => {
    const path = (api?.activePanel?.params as TabParams | undefined)?.path
    window.open(joinBase(encodePath(path ?? "/", true)), "_blank")
  }

  const onMessage = (e: MessageEvent) => {
    if (e.origin !== location.origin || !isShellMessage(e.data) || !api) return
    const from = [...frames.values()].find(
      (f) => f.frame.contentWindow === e.source,
    )
    const msg = e.data
    switch (msg.type) {
      case "openlist:location": {
        const panel = from && api.getPanel(from.panelId)
        if (!from || !panel) return
        from.path = msg.path
        panel.api.updateParameters({ path: msg.path })
        panel.api.setTitle(titleOf(msg.path))
        save()
        return
      }
      case "openlist:open":
        return open(msg.path)
      case "openlist:command":
        return run(msg.command)
    }
  }

  // Paths of closed tabs, newest last, for Shift+T.
  const closed: string[] = []
  const run = (command: ShellCommand) => {
    switch (command) {
      case "palette-new":
        return openPalette(false)
      case "palette-replace":
        return openPalette(true)
      case "duplicate-tab":
        return duplicate()
      case "close-tab":
        return api?.activePanel?.api.close()
      case "reopen-tab": {
        const path = closed.pop()
        if (path) open(path)
      }
    }
  }

  const onKey = (e: KeyboardEvent) => {
    // Ctrl/Cmd+P (handled by the palette itself) always opens a new tab.
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "p")
      paletteReplaces = false
    const command = shellCommandForKey(e)
    if (command) {
      e.preventDefault()
      run(command)
    }
  }

  const fetchState = async (key: string): Promise<string | null> => {
    try {
      const resp = await uiStateGet(key)
      if (resp.code === 200 && resp.data) return resp.data as string
    } catch {}
    return null
  }

  const loadWorkspaces = async () =>
    parseWorkspaces(await fetchState(WORKSPACES_KEY))
  const storeWorkspaces = (list: string[]) => {
    setWorkspaces(list)
    return uiStateSet(WORKSPACES_KEY, JSON.stringify(list)).catch(() => {})
  }
  const goTo = (name: string) => {
    flush()
    location.assign(joinBase(tabsPath(name)))
  }
  const createWorkspace = async () => {
    const raw = window.prompt("New workspace name (letters, digits, - and _)")
    if (raw === null) return
    const name = normalizeWorkspace(raw)
    if (!name) return notify.error(`Not a usable workspace name: ${raw}`)
    const list = await loadWorkspaces()
    if (!list.includes(name)) await storeWorkspaces([...list, name])
    goTo(name)
  }
  const deleteWorkspace = async () => {
    if (ws === DEFAULT_WORKSPACE) return
    if (!window.confirm(`Delete workspace "${ws}" and its tabs?`)) return
    clearTimeout(saveTimer)
    saveTimer = undefined
    await uiStateSet(LAYOUT_KEY, "").catch(() => {})
    try {
      localStorage.removeItem(LAYOUT_KEY)
    } catch {}
    await storeWorkspaces((await loadWorkspaces()).filter((n) => n !== ws))
    location.assign(joinBase(tabsPath(DEFAULT_WORKSPACE)))
  }
  const onPickWorkspace = (e: Event) => {
    const select = e.currentTarget as HTMLSelectElement
    const value = select.value
    select.value = ws
    if (value === NEW_WORKSPACE) createWorkspace()
    else if (value !== ws) goTo(value)
  }

  const restore = async () => {
    if (!api) return
    const list = await loadWorkspaces()
    if (list.includes(ws)) setWorkspaces(list)
    else storeWorkspaces([...list, ws])
    let saved = await fetchState(LAYOUT_KEY)
    // The layout saved before workspaces existed seeds the default one.
    if (!saved && ws === DEFAULT_WORKSPACE)
      saved = await fetchState(LEGACY_LAYOUT_KEY)
    if (saved) lastSaved = saved
    if (!saved) {
      try {
        saved = localStorage.getItem(LAYOUT_KEY)
      } catch {}
    }
    try {
      if (saved) api.fromJSON(JSON.parse(saved))
    } catch {
      api.clear()
    }
    const initial = searchParams["open"]
    if (initial) open(initial)
    else if (api.panels.length === 0) open(getSetting("path_jump_base") || "/")
    api.onDidLayoutChange(save)
    api.onDidRemovePanel((panel) => {
      const path = (panel.params as TabParams | undefined)?.path
      // Moving a tab between groups removes and re-adds the same id.
      setTimeout(() => {
        if (path && api && !api.getPanel(panel.id)) {
          closed.push(path)
          if (closed.length > 50) closed.shift()
        }
      })
    })
  }

  onMount(() => {
    api = createDockview(host, {
      theme: colorMode() === "dark" ? themeDark : themeLight,
      defaultRenderer: "always",
      createComponent: () => new FrameRenderer(frames),
      createWatermarkComponent: (): IWatermarkRenderer => {
        const element = document.createElement("div")
        element.style.cssText =
          "display:flex;height:100%;align-items:center;justify-content:center;opacity:.6"
        element.textContent =
          "n: open here · N: open in a new tab · t: duplicate · w: close · Shift+T: reopen"
        return { element, init: () => {} }
      },
    })
    restore()
    window.addEventListener("message", onMessage)
    document.addEventListener("keydown", onKey)
    document.addEventListener("visibilitychange", onHide)
    window.addEventListener("pagehide", flush)
    host.addEventListener("contextmenu", onContextMenu)
  })

  createEffect(() => {
    api?.updateOptions({
      theme: colorMode() === "dark" ? themeDark : themeLight,
    })
  })

  onCleanup(() => {
    flush()
    window.removeEventListener("message", onMessage)
    document.removeEventListener("visibilitychange", onHide)
    window.removeEventListener("pagehide", flush)
    host.removeEventListener("contextmenu", onContextMenu)
    document.removeEventListener("keydown", onKey)
    clearTimeout(saveTimer)
    api?.dispose()
  })

  const BarButton = (p: {
    icon: typeof BsClockHistory
    label: string
    onClick: () => void
    kbd?: string
  }) => (
    <HStack
      as="button"
      spacing="$1"
      px="$2"
      h="26px"
      rounded="$md"
      color={getMainColor()}
      _hover={{ bgColor: "$neutral4" }}
      title={p.label}
      onClick={p.onClick}
    >
      <Icon as={p.icon} />
      <Text size="sm" display={{ "@initial": "none", "@md": "block" }}>
        {p.label}
      </Text>
      {p.kbd && (
        <Kbd display={{ "@initial": "none", "@md": "inline-block" }}>
          {p.kbd}
        </Kbd>
      )}
    </HStack>
  )

  return (
    <Box h="100vh" w="100vw" overflow="hidden" bgColor="$background">
      <HStack h={`${BAR_HEIGHT}px`} px="$2" spacing="$2">
        <select
          title="Workspace: each one keeps its own tabs"
          value={ws}
          onChange={onPickWorkspace}
          style={{
            height: "26px",
            "max-width": "12rem",
            padding: "0 4px",
            "border-radius": "6px",
            border: "1px solid var(--hope-colors-neutral7)",
            background: "transparent",
            color: getMainColor(),
            "font-size": "14px",
          }}
        >
          <For each={workspaces()}>
            {(name) => (
              <option value={name} selected={name === ws}>
                {name}
              </option>
            )}
          </For>
          <option value={NEW_WORKSPACE}>+ New workspace…</option>
        </select>
        {ws !== DEFAULT_WORKSPACE && (
          <BarButton
            icon={BsTrash}
            label="Delete workspace"
            onClick={deleteWorkspace}
          />
        )}
        <BarButton
          icon={BsClockHistory}
          label="Open"
          kbd="N"
          onClick={() => openPalette(false)}
        />
        <BarButton icon={BsLayoutSplit} label="Split right" onClick={split} />
        <BarButton
          icon={BsBoxArrowUpRight}
          label="Open in browser tab"
          onClick={popOut}
        />
      </HStack>
      <div ref={host} style={{ height: `calc(100vh - ${BAR_HEIGHT}px)` }} />
      <PathJump onOpen={(path, alt) => open(path, paletteReplaces !== alt)} />
    </Box>
  )
}

export default Tabs
