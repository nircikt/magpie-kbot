import { epochMs, toNum } from "./util.mjs"

/**
 * 额度窗口（契约 §P4.3）。三条铁律：
 *   ① 厂商给了 used/limit/reset_at 就原样上报，不自己反算（`remaining_percentage` 只有两位小数，反算失真）；
 *   ② 没报就**省略字段**，绝不填 0——0 在宿主眼里是「已用尽」，会把账号当空账号排到队尾；
 *   ③ 秒级 epoch 必须归一到毫秒（#119），否则卡片显示 1970。
 */
export function quotaWindows(data) {
  const windows = []
  for (const [key, label] of [["five_hours", "5 小时"], ["week", "7 天"], ["month", "月"]]) {
    const window = data?.[key]
    if (!window || window.available === false) continue
    const limit = toNum(window.limit)
    const used = toNum(window.used)
    const remaining = toNum(window.remaining)
    const resetAt = epochMs(window.reset_at)
    if (!Number.isFinite(used) && !Number.isFinite(remaining)) continue
    windows.push({
      name: `${label}额度`,
      ...(Number.isFinite(used) ? { amount: used } : {}),
      ...(Number.isFinite(limit) ? { limit } : {}),
      ...(Number.isFinite(used) && Number.isFinite(limit) && limit > 0
        ? { used: Math.round((used / limit) * 10000) / 100 }
        : {}),
      ...(Number.isFinite(resetAt) ? { resetsAt: resetAt } : {}),
      unit: "额度",
      display: Number.isFinite(remaining)
        ? `剩余 ${remaining}${Number.isFinite(limit) ? ` / ${limit.toLocaleString("zh-CN")}` : ""}`
        : Number.isFinite(used) ? `已用 ${used}` : "未知",
    })
  }
  // 没有窗口数据时才退回总额推算，同样遵守「不填 0」。
  if (!windows.length) {
    const total = toNum(data?.monthly_credits)
    const remaining = toNum(data?.current_credits)
    if (Number.isFinite(total) && total > 0 && Number.isFinite(remaining)) {
      const used = Math.max(0, total - remaining)
      const grantAt = epochMs(data?.next_grant_at)
      windows.push({
        name: "额度",
        amount: used,
        limit: total,
        used: Math.round((used / total) * 10000) / 100,
        unit: "额度",
        display: `剩余 ${remaining} / ${total.toLocaleString("zh-CN")}`,
        ...(Number.isFinite(grantAt) ? { resetsAt: grantAt } : {}),
      })
    }
  }
  return windows
}

/** 套餐名：厂商 `member_name` + `member_type`，缺失时回落到清单里的默认套餐。 */
export function planFromUsage(data, trialPlan = "") {
  if (!data?.member_name) return trialPlan
  return data.member_type === "NORMAL" ? trialPlan : data.member_name
}
