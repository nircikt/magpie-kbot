import assert from "node:assert/strict"
import test from "node:test"
import { strategies } from "../src/gateway.mjs"

const strategy = strategies["quota-first"]

test("网关策略导出的是 quota-first 排列函数", () => {
  assert.equal(typeof strategy, "function")
  assert.deepEqual(strategy(undefined, []), [], "空座位返回空排列")
  assert.deepEqual(strategy(undefined, undefined), [], "座位缺失也不能抛（20ms 预算内抛错=按原序）")
})

test("网关策略：冷却中/将满的账号排最后，其余按 used 升序", () => {
  const seats = [
    { account: "resting", used: 0, resting: true },
    { account: "soon", used: 0, soon: true },
    { account: "busy", used: 90 },
    { account: "fresh", used: 5 },
    { account: "mid", used: 40 },
  ]
  const order = strategy({}, seats)
  assert.deepEqual(order, [3, 4, 2, 1, 0], "fresh(5) → mid(40) → busy(90) → soon → resting")
  assert.equal(order.length, seats.length)
  assert.deepEqual([...order].sort((a, b) => a - b), [0, 1, 2, 3, 4], "必须是合法排列")
})

test("网关策略：used 相同保持原序（稳定排序），权重更高优先", () => {
  const stable = [{ used: 10 }, { used: 10 }, { used: 10 }]
  assert.deepEqual(strategy({}, stable), [0, 1, 2], "同分不得重排")

  const weighted = [{ used: 10, weight: 1 }, { used: 10, weight: 3 }]
  assert.deepEqual(strategy({}, weighted), [1, 0], "权重高的先上")
})

test("网关策略：used 缺失/非法当 0，不把座位丢掉也不猜额度", () => {
  const seats = [{ used: undefined }, { used: "abc" }, { used: -5 }, { used: 3 }]
  const order = strategy({}, seats)
  assert.equal(order.length, 4)
  assert.equal(order[3], 3, "有效的 used=3 应排在三个「当 0」之后")
})