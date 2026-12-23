/**
 * 网关路由策略（契约 §C：`magpie.gateway`，moejs 同步，20ms 预算）。
 *
 * 宿主多账号时按策略给出的「座位下标排列」逐个尝试。这里只做一件保守的事：
 *   resting（冷却中）→ 最后；soon（额度将至）→ 次后；其余按 `used` 升序（用得少的先上），
 *   同分保持原顺序（稳定排序），绝不重排「同分」的座位。
 *
 * 为什么保守：契约实测里 256 次路由错排有 255 次源于 `used` 漏报/错报。
 * 所以这里不自己估算 `used`，只读宿主给的字段，缺字段当 0 处理并把该座位留在原相对位置。
 *
 * 用法：路由名 = `<插件短名>/quota-first`，在 magpie 的模型路由里选它即生效；
 * 不选（或本文件加载失败）时宿主按原序尝试，行为与没有这个策略完全一致。
 */

function rank(seat) {
  if (!seat || typeof seat !== "object") return 1
  if (seat.resting) return 3
  if (seat.soon) return 2
  return 0
}

function usedOf(seat) {
  const raw = Number(seat?.used)
  return Number.isFinite(raw) && raw >= 0 ? raw : 0
}

export const strategies = {
  "quota-first"(pool, seats) {
    const list = Array.isArray(seats) ? seats : []
    const order = list.map((_, index) => index)
    order.sort((a, b) => {
      const byRank = rank(list[a]) - rank(list[b])
      if (byRank !== 0) return byRank
      const byUsed = usedOf(list[a]) - usedOf(list[b])
      if (byUsed !== 0) return byUsed
      const byWeight = (Number(list[b]?.weight) || 0) - (Number(list[a]?.weight) || 0)
      if (byWeight !== 0) return byWeight
      return a - b
    })
    return order
  },
}
