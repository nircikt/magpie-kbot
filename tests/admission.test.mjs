import assert from "node:assert/strict"
import test, { beforeEach } from "node:test"
import { createAdmission, defaultAdmissionLimit, resetAdmission, DEFAULT_LIMIT } from "../src/admission.mjs"

beforeEach(() => resetAdmission())

const key = () => `acct-${Math.random().toString(36).slice(2)}`

test("闸门：超过并发上限的请求排队，等待预算用完回 busy", async () => {
  const gate = createAdmission({ limit: 2, waitMs: 60 })
  const k = key()
  const a = await gate.acquire(k)
  const b = await gate.acquire(k)
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  assert.deepEqual(gate.stats(k), { active: 2, waiting: 0, cooldownUntil: 0 })

  const t0 = Date.now()
  const third = await gate.acquire(k)
  assert.equal(third.ok, false)
  assert.equal(third.reason, "busy")
  assert.ok(third.retryAfterSec >= 1)
  assert.ok(Date.now() - t0 >= 50, "必须真的等过预算才判忙")
  assert.equal(gate.stats(k).waiting, 0, "超时的等待者要出队，不能泄漏")
  a.release(); b.release()
})

test("闸门：释放时把名额交给排头，active 不抖动、不越界", async () => {
  const gate = createAdmission({ limit: 1, waitMs: 500 })
  const k = key()
  const first = await gate.acquire(k)
  const waiting = gate.acquire(k)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(gate.stats(k).waiting, 1, "第二个请求应在排队")

  first.release()
  const second = await waiting
  assert.equal(second.ok, true, "排头应拿到交出来的名额")
  assert.equal(gate.stats(k).active, 1, "交接不应让 active 变成 0 或 2")

  first.release()
  assert.equal(gate.stats(k).active, 1, "重复释放必须幂等")
  second.release()
  assert.equal(gate.stats(k).active, 0)
})

test("闸门：等待中被取消返回 canceled，不打上游也不占名额", async () => {
  const gate = createAdmission({ limit: 1, waitMs: 5_000 })
  const k = key()
  const held = await gate.acquire(k)
  const controller = new AbortController()
  const waiting = gate.acquire(k, { signal: controller.signal })
  await new Promise((resolve) => setTimeout(resolve, 10))
  controller.abort()
  const result = await waiting
  assert.equal(result.ok, false)
  assert.equal(result.reason, "canceled")
  assert.equal(gate.stats(k).waiting, 0)
  held.release()
  assert.equal(gate.stats(k).active, 0)
})

test("冷却：记下 429 后同账号直接回 cooldown，解除后恢复", async () => {
  const gate = createAdmission({ limit: 2, waitMs: 100 })
  const k = key()
  const sec = gate.markCooldown(k, 120)
  assert.equal(sec, 120)
  const blocked = await gate.acquire(k)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, "cooldown")
  assert.ok(blocked.retryAfterSec >= 119 && blocked.retryAfterSec <= 120, `retryAfterSec=${blocked.retryAfterSec}`)

  gate.clearCooldown(k)
  const allowed = await gate.acquire(k)
  assert.equal(allowed.ok, true)
  allowed.release()
})

test("冷却：只延长不缩短，且封顶（Retry-After 巨大值不冻死账号）", async () => {
  const gate = createAdmission({ limit: 1, cooldownMaxSec: 60 })
  const k = key()
  gate.markCooldown(k, 30)
  const first = gate.stats(k).cooldownUntil
  gate.markCooldown(k, 5)
  assert.equal(gate.stats(k).cooldownUntil, first, "小值不得覆盖刚记下的大值")
  const capped = gate.markCooldown(k, 99_999)
  assert.equal(capped, 60, "必须封顶到 cooldownMaxSec")
})

test("闸门宽度：默认不超过 DEFAULT_LIMIT，也不超过清单声明", async () => {
  assert.equal(defaultAdmissionLimit(6), DEFAULT_LIMIT)
  assert.equal(defaultAdmissionLimit(1000), DEFAULT_LIMIT)
  assert.equal(defaultAdmissionLimit(2), 2)
  assert.equal(defaultAdmissionLimit(0), DEFAULT_LIMIT)
  assert.equal(defaultAdmissionLimit("x"), DEFAULT_LIMIT)
})

test("闸门状态是进程级共享：两个 admission 实例共用同一份计数", async () => {
  const a = createAdmission({ limit: 1, waitMs: 40 })
  const b = createAdmission({ limit: 1, waitMs: 40 })
  const k = key()
  const held = await a.acquire(k)
  const blocked = await b.acquire(k)
  assert.equal(blocked.ok, false, "另一个实例也要看到名额已被占")
  held.release()
  assert.equal(a.stats(k).active, 0)
})