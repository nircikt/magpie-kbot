/**
 * 账号级并发闸门 + 429 冷却（进程级共享）。
 *
 * 为什么需要：manifest 的 `maxConcurrency` 是宿主放行上限，宿主不知道这家厂商的额度有多大。
 * kbot 体验版是 5h 540 / 周 1200 / 月 2000，16 并发打满就是自己撞自己：上游回 429，
 * 网关按文案分类成 failRate 后指数重试 1000/2000/4000ms，用户看到的是 30–50s 挂死。
 * 这里做两件事：
 *   ① 闸门：每账号同时最多 `limit` 个上游请求，多出来的排队（有等待预算，超时回 429 让宿主退避）；
 *   ② 冷却：上游真回了 429，按 `Retry-After` 把该账号冻结一段时间，期间直接 429 秒回，不打上游。
 *
 * 状态挂 `globalThis[Symbol.for(...)]`：GUI 与网关是两个插件实例，实例级闸门等于没闸门
 * （与 #64 模型目录缓存、#120 额度缓存同一理由）。
 */

const GATE = Symbol.for("magpie.kbot.admission")

function sharedGate() {
  return (globalThis[GATE] ??= { gates: new Map(), cooldowns: new Map() })
}

export const DEFAULT_LIMIT = 4
export const DEFAULT_WAIT_MS = 120_000
export const COOLDOWN_MAX_SEC = 600

/**
 * 默认闸门宽度：不超过清单里的 `maxConcurrency`，也不超过 DEFAULT_LIMIT。
 * 清单是宿主放行上限，闸门是「我们自己知道额度有多小」的那层，取两者较小值。
 */
export function defaultAdmissionLimit(manifestLimit = DEFAULT_LIMIT) {
  const declared = Math.trunc(Number(manifestLimit))
  if (!Number.isFinite(declared) || declared <= 0) return DEFAULT_LIMIT
  return Math.min(DEFAULT_LIMIT, Math.max(1, declared))
}

/**
 * @param {{limit?: number, waitMs?: number, cooldownMaxSec?: number}} options
 */
export function createAdmission(options = {}) {
  const limit = Math.max(1, Math.trunc(Number(options.limit)) || DEFAULT_LIMIT)
  const waitMs = Math.max(0, Math.trunc(Number(options.waitMs ?? DEFAULT_WAIT_MS)))
  const cooldownMaxSec = Math.max(1, Math.trunc(Number(options.cooldownMaxSec ?? COOLDOWN_MAX_SEC)))

  const gateOf = (key) => {
    const state = sharedGate()
    let gate = state.gates.get(key)
    if (!gate) {
      gate = { active: 0, waiters: [] }
      state.gates.set(key, gate)
    }
    return gate
  }

  const cooldownUntil = (key) => {
    const until = sharedGate().cooldowns.get(key)
    if (!until) return 0
    if (until <= Date.now()) {
      sharedGate().cooldowns.delete(key)
      return 0
    }
    return until
  }

  /** 上游 429 后冻结该账号；只延长不缩短，避免小 `Retry-After` 覆盖刚记下的大值。 */
  const markCooldown = (key, seconds) => {
    const raw = Number(seconds)
    const sec = Number.isFinite(raw) && raw > 0 ? Math.min(cooldownMaxSec, Math.max(1, Math.ceil(raw))) : 5
    const until = Date.now() + sec * 1000
    const existing = sharedGate().cooldowns.get(key) ?? 0
    sharedGate().cooldowns.set(key, Math.max(existing, until))
    return sec
  }

  const clearCooldown = (key) => sharedGate().cooldowns.delete(key)

  /** 释放必须幂等：宿主可能重复 cancel，重复减一会把并发上限越放越大。 */
  function makeRelease(key) {
    let released = false
    return () => {
      if (released) return
      released = true
      const gate = gateOf(key)
      // 有名额等待者时「直接把名额交给排头」（active 不减），否则才真正减一。
      while (gate.waiters.length) {
        const waiter = gate.waiters.shift()
        if (waiter.grant()) return
      }
      gate.active = Math.max(0, gate.active - 1)
    }
  }

  /**
   * 取一个执行名额。
   * @returns {Promise<{ok: true, release: () => void} | {ok: false, reason: "cooldown"|"busy"|"canceled", retryAfterSec?: number}>}
   */
  async function acquire(key, { signal } = {}) {
    const until = cooldownUntil(key)
    if (until > Date.now()) {
      return { ok: false, reason: "cooldown", retryAfterSec: Math.max(1, Math.ceil((until - Date.now()) / 1000)) }
    }
    if (signal?.aborted) return { ok: false, reason: "canceled" }
    const gate = gateOf(key)
    if (gate.active < limit) {
      gate.active += 1
      return { ok: true, release: makeRelease(key) }
    }

    return await new Promise((resolve) => {
      const waiter = { done: false, resolve, grant: null }
      let timer = null

      function drop() {
        const index = gate.waiters.indexOf(waiter)
        if (index >= 0) gate.waiters.splice(index, 1)
      }

      function finish(value) {
        if (waiter.done) return
        waiter.done = true
        if (timer) clearTimeout(timer)
        signal?.removeEventListener?.("abort", onAbort)
        resolve(value)
      }

      function onAbort() {
        drop()
        finish({ ok: false, reason: "canceled" })
      }

      waiter.grant = () => {
        if (waiter.done) return false
        waiter.done = true
        if (timer) clearTimeout(timer)
        signal?.removeEventListener?.("abort", onAbort)
        resolve({ ok: true, release: makeRelease(key) })
        return true
      }

      gate.waiters.push(waiter)
      if (waitMs > 0) {
        timer = setTimeout(() => {
          drop()
          finish({ ok: false, reason: "busy", retryAfterSec: Math.max(1, Math.ceil(waitMs / 1000)) })
        }, waitMs)
        timer?.unref?.()
      }
      signal?.addEventListener?.("abort", onAbort, { once: true })
    })
  }

  const stats = (key) => ({
    active: gateOf(key).active,
    waiting: gateOf(key).waiters.length,
    cooldownUntil: cooldownUntil(key),
  })

  return { limit, waitMs, cooldownMaxSec, acquire, cooldownUntil, markCooldown, clearCooldown, stats }
}

/** 测试用：清空进程级闸门与冷却（生产代码不要调）。 */
export function resetAdmission() {
  const state = sharedGate()
  state.gates.clear()
  state.cooldowns.clear()
}
