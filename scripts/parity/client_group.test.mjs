import assert from "node:assert/strict"
import { test } from "node:test"

import { retireClientGroup } from "./client_group.mjs"

const noGroup = () => Object.assign(new Error("no process group"), { code: "ESRCH" })

test("drains the original group before returning, even without a subsequent launch", async () => {
  const oldGroup = 123
  const groups = new Map([[oldGroup, ["old helper"]], [456, ["fixture server", "terminal child"]]])
  const signals = []
  await retireClientGroup(oldGroup, {
    signal(group, value) {
      assert.equal(group, -oldGroup)
      signals.push(value)
      if (!groups.has(oldGroup)) throw noGroup()
    },
    async wait() {
      groups.delete(oldGroup)
    },
  })
  assert.deepEqual(signals, ["SIGKILL", 0, 0])
  assert.deepEqual([...groups.values()], [["fixture server", "terminal child"]])
})

test("an already-gone group requires no further signal", async () => {
  const signals = []
  await retireClientGroup(123, {
    signal(group, value) {
      signals.push([group, value])
      throw noGroup()
    },
  })
  assert.deepEqual(signals, [[-123, "SIGKILL"]])
})

test("refuses an undrained or inaccessible group", async () => {
  await assert.rejects(retireClientGroup(123, { signal() {}, async wait() {} }), /did not retire/)
  const denied = Object.assign(new Error("permission denied"), { code: "EPERM" })
  await assert.rejects(retireClientGroup(123, { signal() { throw denied } }), { code: "EPERM" })
  await assert.rejects(retireClientGroup(0), /invalid owned desktop/)
})
