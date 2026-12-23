import { toNum } from "./util.mjs"

/**
 * 倍率（契约 §P4.2 模型字段）：magpie 只认 `rate` 这个**字符串**字段
 * （`"x0.5"` → GUI 显示 `0.5×`）。`rate: 0` 的语义是「没给倍率」——
 * 既不是免费，也不能拿 0 冒充（省略才是诚实的未知）。
 *
 * 来源优先级（2026-12-24 实测 `/harness/models` 7 行）：
 *   ① 厂商自己的倍率槽位 `coefficient`。**显式 0**（`"0"` / `"0.0"` / 数字 0）是
 *      「0 倍」——限免模型，要写 `"x0.0"`，不能和「没给」混为一谈；
 *   ② 价目表 `cost.input`（元/百万输入 tokens）。同机对照证明这就是这些聚合站的
 *      「倍率」口径：GLM-5.3 = 8、Kimi-K2.7-Code = 6.5、Qwen3.8-Max = 12，与
 *      loomy / xiaoyiwork 两家插件报给宿主的 `rate` 逐条一致。这里 0 只代表「没报价」，
 *      **不能**推出 0 倍；
 *   ③ 两者都没有 → 不写 `rate`（诚实未知，绝不填 0）。
 */
export const rateText = (n) => {
  const value = Math.round(n * 100) / 100
  return `x${Number.isInteger(value) ? value.toFixed(1) : value}`
}

/** 厂商给的「显式 0 倍」：`0` / `"0"` / `"0.0"`。空串与 null 是「没给」，不算。 */
export function explicitZero(raw) {
  if (typeof raw === "number") return raw === 0
  const text = String(raw ?? "").trim()
  return /^0(?:\.0+)?$/.test(text)
}

/** `"0.5"` / `"x0.5"` / `"0.5x"` / `"0.5倍"` / `0.5` → `"x0.5"`；空、非法 → undefined。 */
export function rateValue(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? rateText(raw) : undefined
  const text = String(raw ?? "").trim()
  if (!text) return undefined
  const matched = text.match(/^[x×]?\s*(\d+(?:\.\d+)?)\s*(?:[x×]|倍)?$/i)
  if (!matched) return undefined
  const value = Number(matched[1])
  return Number.isFinite(value) && value > 0 ? rateText(value) : undefined
}

export function rateOf(item) {
  if (explicitZero(item?.coefficient)) return "x0.0"
  const quoted = rateValue(item?.coefficient)
  if (quoted) return quoted
  // 价目表缺失时的 toNum 守卫与 #114 同口径：null/空串是「没报」，不是 0。
  const price = toNum(item?.cost?.input)
  return Number.isFinite(price) && price > 0 ? rateText(price) : undefined
}

/**
 * 促销文案里的折扣系数（`0 < factor < 1`）。只认能唯一确定含义的写法：
 *   `8折` / `8.5折`        → 0.8 / 0.85
 *   `30% off` / `立减30%`  → 0.7
 * 裸 `30%`（不知道是折扣还是折扣率）一律不猜 → undefined。
 */
export function discountFactor(text) {
  const raw = String(text ?? "")
  if (!raw) return undefined
  const zhe = raw.match(/(\d+(?:\.\d+)?)\s*折/)
  if (zhe) {
    const factor = Number(zhe[1]) / 10
    return Number.isFinite(factor) && factor > 0 && factor < 1 ? factor : undefined
  }
  const off = raw.match(/(?:立减|减)\s*(\d+(?:\.\d+)?)\s*%/) || raw.match(/(\d+(?:\.\d+)?)\s*%\s*off/i)
  if (off) {
    const factor = 1 - Number(off[1]) / 100
    return Number.isFinite(factor) && factor > 0 && factor < 1 ? factor : undefined
  }
  return undefined
}

/**
 * 折扣前倍率 `rateWas`：只有厂商文案里能唯一解出折扣、且现价倍率有效时才写。
 * 解不出就省略——宁可少一个字段，也不编一个「原价」。
 */
export function rateWasOf(item, rate) {
  const factor = discountFactor([item?.discountLabel, item?.tag].map((value) => String(value ?? "")).join(" "))
  if (factor === undefined || !rate) return undefined
  const current = Number(String(rate).replace(/^[x×]/i, ""))
  if (!Number.isFinite(current) || current <= 0) return undefined
  const was = current / factor
  if (!Number.isFinite(was) || was <= current) return undefined
  return rateText(was)
}

/**
 * 模型选择器可见标签（契约 §P4.2：`tag` ≤16 字符纯文本）。
 * 只搬厂商自己写的促销文案（`discountLabel` 优先，其次 `tag`），不自己造句。
 */
export function tagOf(item) {
  for (const raw of [item?.discountLabel, item?.tag]) {
    const text = String(raw ?? "").replace(/\s+/g, " ").trim()
    if (text) return text.slice(0, 16)
  }
  return undefined
}

/**
 * `free` = 「不消耗本订阅的额度或积分」（契约 §P4.2），会被宿主的 Free first 路由优先派发，
 * 所以**只能从厂商自己的声明判**，绝不从「价目表 0 / 没报价」反推
 * （battle-tested：rate=0 的 51 条里只有 13 条真 free）。
 * 两条厂商声明：① 文字里明写「免费」；② 显式 0 倍（`coefficient: 0`）。
 */
export function freeOf(item, rate) {
  const text = [item?.discountLabel, item?.tag, item?.name].map((value) => String(value ?? "")).join(" ")
  if (/免费/.test(text)) return true
  return rate === "x0.0"
}
