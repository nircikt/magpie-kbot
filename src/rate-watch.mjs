import { rateOf } from "./rate.mjs"

/**
 * 倍率快照：目录缓存 10 分钟 + 宿主自己还有一层缓存，厂商改价/上下架后界面最多滞后十几分钟。
 * 这里给每次刷新留一份 id → rate 的快照，用来回答「这次刷新到底变了什么」：
 * 变化写进日志（不打断请求、不改返回），需要时也能被自检直接读取。
 *
 * 状态挂 `globalThis`：GUI 与网关是两个实例，实例级快照永远比不出差异。
 */
const WATCH = Symbol.for("magpie.kbot.rateWatch")

const store = () => (globalThis[WATCH] ??= new Map())

/**
 * @param {string} accountKey 账号身份（含 utdId/userId，防串号）
 * @param {Array<object>} rows 厂商目录原始行
 * @returns {Array<{id: string, from: string|undefined, to: string|undefined}>} 相对上一次刷新的变化
 */
export function noteRates(accountKey, rows) {
  const next = new Map()
  for (const row of rows ?? []) {
    if (row && typeof row.model === "string") next.set(row.model, rateOf(row))
  }
  const previous = store().get(accountKey)
  store().set(accountKey, next)
  if (!previous) return []

  const changes = []
  for (const [id, to] of next) {
    const from = previous.get(id)
    if (from !== to) changes.push({ id, from, to })
  }
  for (const [id, from] of previous) {
    if (!next.has(id)) changes.push({ id, from, to: undefined })
  }
  return changes
}

export function lastRates(accountKey) {
  const snapshot = store().get(accountKey)
  return snapshot ? Object.fromEntries(snapshot) : undefined
}

/** 测试用：清空进程级快照。 */
export function resetRates() {
  store().clear()
}
