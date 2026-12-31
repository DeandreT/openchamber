import assert from "node:assert/strict"
import { createHash } from "node:crypto"

const digest = text => createHash("sha256").update(`verify-picker:${text}`).digest("hex")
const neon = "Gemini 4 Neon"
const opus = "Claude Opus 5.5"
const primary = { input: 3, cachedInput: 0.15, output: 15 }
const secondary = { input: 0.5, cachedInput: 0.05, output: 2.5 }

// The examples carry public display data only. Padding preserves catalog scale,
// including the ratio of paired and Fast choices, without using account data.
export function pickerProvider() {
  /** @type {import('../../packages/ui/src/lib/opencode/devin').DevinPickerChoice[]} */
  const choices = []
  const add = (family, label, details = {}) => choices.push({
    modelID: `local-${digest(label)}`, label, family: { id: digest(family), label: family }, ...details,
  })
  add("Adaptive", "Adaptive")
  for (const effort of ["Low", "Medium", "High", "XHigh"]) {
    add(neon, `${neon} ${effort}`, effort === "XHigh" ? { cost: primary, context: 100000, output: 8000 } : {})
  }
  add(opus, `${opus} High`)
  add(opus, `${opus} XHigh`)
  add(opus, `${opus} XHigh Fast`, { cost: { input: 8, cachedInput: 0.4, output: 40 } })
  const pair = (lead, sidekick, details) => add("Fusion", `Fusion (${lead} + ${sidekick})`, details)
  pair(`${neon} XHigh`, "SWE-2.1 Medium", { cost: { ...primary, sidekick: secondary } })
  pair(`${neon} XHigh`, "SWE-2.1 Low")
  pair(`${neon} High`, "SWE-2.1 Medium")
  pair(`${opus} XHigh`, "SWE-2.1 Medium")
  pair(`${opus} XHigh Fast`, "SWE-2.1 Medium")
  for (let i = 0; i < 1117; i++) {
    const n = i < 600 ? i : i - 600
    pair(`Lead ${n % 20} High${i < 600 ? " Fast" : ""}`, `Helper ${Math.floor(n / 20)}`)
  }
  for (let i = 0; i < 315; i++) {
    const family = `Sample ${i % 55}`
    add(family, `${family} Variant ${i}`)
  }
  assert.equal(new Set(choices.map(row => row.modelID)).size, 1445)
  assert.equal(new Set(choices.map(row => row.family?.id)).size, 59)
  assert.equal(choices.filter(row => row.family?.label === "Fusion").length, 1122)
  assert.equal(choices.filter(row => /\bFast\b/.test(row.label)).length, 602)
  const managed = "aisdk:openchamber-devin"
  return {
    id: "devin", name: "Devin", activation: "enabled", package: managed,
    models: choices.map(devin => ({
      providerID: "devin", id: devin.modelID, modelID: devin.modelID, name: devin.label, devin,
      enabled: true, package: managed, variants: [], cost: [], limit: { context: devin.context, output: devin.output },
      capabilities: { tools: true, input: ["text"], output: ["text"] },
    })),
  }
}
