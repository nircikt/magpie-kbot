import { quotaWindows, planFromUsage } from "./quota.mjs"
import { toNum } from "./util.mjs"

/**
 * usage 卡片的成功值（契约 §3.2）。`user` / `balance` 是卡片扩展字段：
 * 昵称与当前积分原样上报，厂商没报就省略——绝不填 0（0 会被当已耗尽）。
 */
export function usageValue(data, { credential, actions = [], trialPlan = "" } = {}) {
  const balance = toNum(data?.current_credits)
  return {
    windows: quotaWindows(data),
    plan: planFromUsage(data, trialPlan),
    actions,
    ...(credential?.nickname ? { user: credential.nickname } : {}),
    ...(Number.isFinite(balance) ? { balance } : {}),
  }
}

/**
 * usage 卡片的失败值：**保留上一次的窗口**，避免上游抖动时卡片闪成空白；
 * 只有真实鉴权失败才标 `expired`，其余 `kept`（读到 401 也算鉴权失败，哪怕响应体认不出文案）。
 */
export function usageFailureValue(error, { previous, expired = false, actions = [] } = {}) {
  return {
    error: String(error?.message || error),
    windows: previous?.windows ?? [],
    ...(previous?.plan ? { plan: previous.plan } : {}),
    ...(previous?.user ? { user: previous.user } : {}),
    ...(Number.isFinite(previous?.balance) ? { balance: previous.balance } : {}),
    signIn: expired ? "expired" : "kept",
    actions,
  }
}
