/**
 * 纯工具：数值归一与身份哈希。
 *
 * 这里的 `toNum` 是 #114 铁律的唯一实现：厂商字段 null/空串是「没报」，不是 0。
 * 裸 `Number(null) === 0` 会伪造出「额度已用尽 100%」「balance:0」「resetsAt: 1970」。
 */
export const toNum = (v) => (v == null || v === "" ? undefined : Number(v))

/**
 * #119：厂商 epoch 可能是秒。`resetsAt` 必须是毫秒，否则卡片把重置时间显示成 1970。
 * 与 activity.mjs 的 `evaluateActivity` 同一口径（<1e11 视为秒）。
 */
export const epochMs = (v) => {
  const n = toNum(v)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return n < 1e11 ? n * 1000 : n
}

/** 整数夹取：配置项（并发/等待预算）越界时回落到模型自己的默认值。 */
export function clampInt(value, min, max, fallback) {
  const n = Math.trunc(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/** 正数判定：0 与负数都当「没给」。 */
export const positive = (v) => {
  const n = toNum(v)
  return Number.isFinite(n) && n > 0 ? n : undefined
}
