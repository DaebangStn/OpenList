// Tab workspaces: each one keeps its own tab layout on the server under its
// own ui_state key, so windows on different workspaces never overwrite each
// other. Kept free of other imports so node --test can load it directly.

export const DEFAULT_WORKSPACE = "default"
/** The single layout key used before workspaces existed; read once to seed
 * the default workspace. */
export const LEGACY_LAYOUT_KEY = "openlist.tabs.layout"
export const WORKSPACES_KEY = "openlist.tabs.workspaces"

// ui_state keys are [A-Za-z0-9._-]{1,64}; the layout prefix takes 21 of them.
const NAME = /^[A-Za-z0-9_-]{1,40}$/

/** A usable workspace name, or null. Spaces become "-". */
export const normalizeWorkspace = (raw: string): string | null => {
  const name = raw.trim().replace(/\s+/g, "-")
  return NAME.test(name) ? name : null
}

export const layoutKey = (ws: string) => `${LEGACY_LAYOUT_KEY}.${ws}`

/** The stored workspace list, deduplicated, default first. */
export const parseWorkspaces = (raw: string | null | undefined): string[] => {
  let list: unknown = []
  try {
    list = JSON.parse(raw ?? "[]")
  } catch {}
  const names = Array.isArray(list)
    ? list.filter(
        (n): n is string =>
          typeof n === "string" && normalizeWorkspace(n) === n,
      )
    : []
  return [...new Set([DEFAULT_WORKSPACE, ...names])]
}

export const tabsPath = (ws: string) =>
  ws === DEFAULT_WORKSPACE ? "/@tabs" : `/@tabs?ws=${ws}`
