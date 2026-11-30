/// <reference types="node" />
// Run with: node --test src/utils/workspace.test.ts
import assert from "node:assert/strict"
import { test } from "node:test"
import {
  DEFAULT_WORKSPACE,
  LEGACY_LAYOUT_KEY,
  layoutKey,
  normalizeWorkspace,
  parseWorkspaces,
  tabsPath,
} from "./workspace.ts"

test("names keep letters, digits, - and _; spaces become -", () => {
  assert.equal(normalizeWorkspace(" pgn paper "), "pgn-paper")
  assert.equal(normalizeWorkspace("das_2"), "das_2")
  assert.equal(normalizeWorkspace(""), null)
  assert.equal(normalizeWorkspace("a/b"), null)
  assert.equal(normalizeWorkspace("x".repeat(41)), null)
})

test("each workspace has its own server key that fits the 64-char limit", () => {
  assert.equal(layoutKey("default"), "openlist.tabs.layout.default")
  assert.notEqual(layoutKey("a"), layoutKey("b"))
  assert.ok(layoutKey("x".repeat(40)).length <= 64)
  assert.notEqual(layoutKey(DEFAULT_WORKSPACE), LEGACY_LAYOUT_KEY)
})

test("workspace list always starts with default and drops junk", () => {
  assert.deepEqual(parseWorkspaces(null), ["default"])
  assert.deepEqual(parseWorkspaces("not json"), ["default"])
  assert.deepEqual(parseWorkspaces('["pgn","default","pgn","a/b",3]'), [
    "default",
    "pgn",
  ])
})

test("the default workspace lives at plain /@tabs", () => {
  assert.equal(tabsPath("default"), "/@tabs")
  assert.equal(tabsPath("pgn"), "/@tabs?ws=pgn")
})
