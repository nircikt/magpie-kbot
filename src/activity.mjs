import { readCreditActivity } from "./harness.mjs"

/**
 * 积分活动（签到 / 每日领取）
 *
 * 设计铁律（KNOWN_ISSUES 陷阱 #96）：
 *  - 只有服务端流水的实证才能报 status="done"，绝不读静态规则/额度上限就谎报"已发放"。
 *  - 当前渠道没有公开的自动签到端点；因此默认返回 "manual" 引导用户去官网领取。
 *  - 若上游某天暴露了明确的"今日已领"字段或流水，本模块会优先采信，自动升级为 done。
 *
 * 返回形状：{ status, credit, message, detail }
 *  status ∈ "inactive" | "done" | "manual" | "unavailable"
 */

function beijingDay(ms) {
  // Asia/Shanghai 自然日 key（UTC+8，无夏令时），如 "2026-12-08"
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(new Date(ms))
  } catch {
    return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)
  }
}

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/**
 * 从服务端响应里找出"今日已领取"的实证。
 * 只认两类证据：
 *  1) 明确的今日签到/领取标记字段（布尔/正数）；
 *  2) 流水数组里今日 (Asia/Shanghai) 的入账行。
 * 找不到就返回 null —— 调用方据此报 manual，不虚报。
 */
export function todayClaimEvidence(data, now = Date.now()) {
  if (!data || typeof data !== "object") return null
  const day = beijingDay(now)
  const explicitKeys = [
    "today_claimed", "todayCheckedIn", "today_checkin", "daily_claimed",
    "sign_in_today", "checked_in_today", "today_granted", "todaySignIn",
  ]
  for (const key of explicitKeys) {
    const value = data[key]
    if (value === true || num(value) > 0) {
      return { source: `field:${key}`, credit: num(value) || 1 }
    }
  }
  // 流水：兼容常见的流水字段名与入账事件名
  const flow = data.transactions ?? data.records ?? data.bills ?? data.flow ?? data.consumptions ?? []
  if (Array.isArray(flow)) {
    let total = 0
    let hits = 0
    for (const row of flow) {
      if (!row || typeof row !== "object") continue
      const t = row.occurredTime ?? row.occurred_at ?? row.time ?? row.createdAt ?? row.date ?? ""
      if (!String(t).startsWith(day)) continue
      const title = String(row.title ?? row.event ?? row.eventName ?? row.name ?? row.reason ?? "")
      const delta = num(row.pointDelta ?? row.points ?? row.amount ?? row.total_amount ?? row.value)
      const isGrant = /签到|每日|登录|赠送|领取|sign.?in|daily|check.?in|grant/i.test(title)
        || String(row.entryType ?? row.type ?? "").toUpperCase() === "GRANT"
      if (isGrant && delta > 0) { total += delta; hits += 1 }
    }
    if (hits > 0) return { source: "ledger", credit: total }
  }
  return null
}

/** 纯函数：把额度响应判定为活动状态。 */
export function evaluateActivity(data, now = Date.now()) {
  const evidence = todayClaimEvidence(data, now)
  const credit = num(data?.current_credits ?? data?.availablePoints ?? 0)
  const nextGrantAt = num(data?.next_grant_at ?? data?.nextGrantAt ?? 0)
  const detail = {
    credit,
    gifted: num(data?.gifted_credits),
    nextGrantAt,
    nextGrantAtText: nextGrantAt ? new Date(nextGrantAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : "",
    source: "credit/usage",
  }
  if (evidence) {
    return {
      status: "done",
      credit: evidence.credit,
      message: `今日已领取 ${evidence.credit} 积分（服务端流水实证：${evidence.source}）`,
      detail: { ...detail, evidence },
    }
  }
  return {
    status: "manual",
    credit: 0,
    message: `未检测到今日签到入账。当前积分 ${credit}，下次发放 ${detail.nextGrantAtText || "见官网"}；请前往官网手动领取，插件不虚报已发放。`,
    detail,
  }
}

/** 供 magpie auth.checkin(getAuth) 钩子调用。 */
export async function checkinStatus(getAuth) {
  let auth
  try { auth = await getAuth() } catch { return { status: "inactive", credit: 0, message: "未登录" } }
  let authKey = auth?.key || auth?.access || ""
  if (!authKey) return { status: "inactive", credit: 0, message: "未登录" }
  let credential
  try { credential = JSON.parse(String(authKey)) } catch { return { status: "inactive", credit: 0, message: "凭据格式异常" } }
  if (!credential.utdId) return { status: "inactive", credit: 0, message: "凭据缺少设备标识" }
  try {
    const data = await readCreditActivity(credential)
    return evaluateActivity(data)
  } catch (error) {
    return {
      status: "unavailable",
      credit: 0,
      message: `活动状态暂不可用：${String(error?.message || error)}`,
      detail: { source: "credit/usage" },
    }
  }
}
