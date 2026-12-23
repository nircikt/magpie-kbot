import assert from "node:assert/strict"
import test, { beforeEach } from "node:test"
import { lastRates, noteRates, resetRates } from "../src/rate-watch.mjs"

beforeEach(() => resetRates())

const key = () => `watch-${Math.random().toString(36).slice(2)}`

test("倍率快照：首次刷新只建基线，不报变化", () => {
  const k = key()
  const changes = noteRates(k, [
    { model: "glm-5.3", cost: { input: 8 } },
    { model: "qwen3.8-max", cost: { input: 12 } },
  ])
  assert.deepEqual(changes, [], "第一次没有可比对象")
  assert.deepEqual(lastRates(k), { "glm-5.3": "x8.0", "qwen3.8-max": "x12.0" })
})

test("倍率快照：改价、上下架都能比出来", () => {
  const k = key()
  noteRates(k, [
    { model: "glm-5.3", cost: { input: 8 } },
    { model: "kimi-k2.7-code", cost: { input: 6.5 } },
  ])
  const changes = noteRates(k, [
    { model: "glm-5.3", coefficient: "0.5", cost: { input: 8 } },
    { model: "MiniMax-M2.5", cost: { input: 2.1 } },
  ])
  const byId = Object.fromEntries(changes.map((row) => [row.id, row]))
  assert.deepEqual(byId["glm-5.3"], { id: "glm-5.3", from: "x8.0", to: "x0.5" }, "coefficient 覆盖价目表要报出来")
  assert.deepEqual(byId["kimi-k2.7-code"], { id: "kimi-k2.7-code", from: "x6.5", to: undefined }, "下架的模型要报出来")
  assert.deepEqual(byId["MiniMax-M2.5"], { id: "MiniMax-M2.5", from: undefined, to: "x2.1" }, "新增的模型要报出来")
})

test("倍率快照：倍率没变就不报（不制造噪音）", () => {
  const k = key()
  const rows = [{ model: "glm-5.3", cost: { input: 8 } }]
  noteRates(k, rows)
  assert.deepEqual(noteRates(k, rows), [], "同价刷新必须静默")
})

test("倍率快照按账号隔离", () => {
  const a = key()
  const b = key()
  noteRates(a, [{ model: "glm-5.3", cost: { input: 8 } }])
  assert.deepEqual(noteRates(b, [{ model: "glm-5.3", cost: { input: 12 } }]), [], "另一个账号首刷不应比出差异")
  assert.deepEqual(lastRates(b), { "glm-5.3": "x12.0" })
  assert.deepEqual(lastRates(a), { "glm-5.3": "x8.0" })
})