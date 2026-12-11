import { readCreditActivity, readDailyBill, claimMemberGift } from "./harness.mjs"

/**
 * 积分活动（签到 / 每日领取）
 *
 * 设计铁律（KNOWN_ISSUES 陷阱 #96 / BUG #77）：
 *  - 只有服务端流水的实证才能报 outcome="done"，绝不读静态规则/额度上限就谎报"已发放"。
 *  - 当前渠道没有每日签到活动/领取端点：报 "inactive"（宿主显示「当前没有签到活动」）。
 *    绝不报 "captcha"——契约里 captcha 专指「厂商要求人机验证」，宿主会显示
 *    「需要验证码：请在它自己的 App 里签到」，对本渠道是误导（BUG #77）。
 *  - 若上游某天暴露了明确的"今日已领"字段或流水，本模块会优先采信，自动升级为 done。
 *
 * 契约 §P1.2 ⑥ 返回形状：{outcome, credit, message, until?, evidence?}。
 *  outcome ∈ inactive | done | captcha | failed —— 全是契约枚举内的合法值，
 *  自定义 status/manual 会被宿主改写成 failed。
 *
 *  注意：额度响应的 next_grant_at 是「月度积分发放」（实测 2027-01-02），
 *  不是签到日切，不能当签到的 until。签到冷却用北京时间次日 00:00。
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

/** 北京时间次日 00:00 的 epoch ms —— 签到冷却的正确 until（不是月度发放时间）。 */
function nextBeijingMidnight(now) {
  const shanghai = now + 8 * 3600_000
  const next = (Math.floor(shanghai / 86_400_000) + 1) * 86_400_000
  return next - 8 * 3600_000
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
      // BUG #79：布尔 true 只证明「已领」，不证明点数——绝不编造 credit=1（Number(true)===1 陷阱）。
      const credit = value === true ? 0 : num(value)
      return { source: `field:${key}`, credit }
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
      // 时间戳三种形态都要认：数字（秒/毫秒）→ 北京时间自然日；
      // ISO 字符串（含 Z / +00:00）必须先 Date.parse 成 epoch 再取北京日，
      // 否则跨北京日切的 UTC 时间戳按字符串前缀会漏判（BUG #59）。
      let stamp
      if (typeof t === "number" || /^\d{10,13}$/.test(String(t))) {
        const n = Number(t)
        stamp = beijingDay(n < 1e12 ? n * 1000 : n)
      } else {
        // 厂商无时区后缀的日期时间按北京时间解（BUG #68）：Date.parse 默认按宿主本地时区，
        // 非 +8 宿主会把晚间流水错判到次日。ISO 带 Z/偏移的仍按原样解析。
        const s = String(t)
        const naive = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s) && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)
        const parsed = Date.parse(naive ? `${s.replace(" ", "T")}+08:00` : s)
        stamp = Number.isFinite(parsed) ? beijingDay(parsed) : s
      }
      if (!stamp.startsWith(day)) continue
      const title = String(row.title ?? row.event ?? row.eventName ?? row.name ?? row.reason ?? "")
      // BUG #85：布尔 true 只证明「有这笔入账」，不证明点数（Number(true)===1 陷阱，同 #79）。
      const rawDelta = row.pointDelta ?? row.points ?? row.amount ?? row.total_amount ?? row.value
      const delta = rawDelta === true ? 0 : num(rawDelta)
      // BUG #80：月度发放/购买/充值入账不是签到实证——entryType=GRANT 单独不够，
      // 必须标题命中签到/每日/赠送语义且排除非签到来源，否则把月赠 2000 当「今日已签到」。
      const excluded = /月度|每月|月赠|monthly|购买|充值|付费|purchase|paid|退款|refund/i.test(title)
      const daily = /签到|每日|登录|赠送|领取|sign.?in|daily|check.?in/i.test(title)
      const isGrant = daily && !excluded
      if (isGrant && (delta > 0 || rawDelta === true)) { total += delta; hits += 1 }
    }
    if (hits > 0) return { source: "ledger", credit: total }
  }
  return null
}

/**
 * 契约 §P1.2 ⑥：checkin 返回 {outcome, credit?, streak?, message?, until?}。
 * outcome ∈ claimed | done | ineligible | inactive | captcha | failed —— 无效值会被宿主改写成 failed，
 * 所以这里绝不返回自定义的 status/manual 等名字。
 */
function verdict(outcome, { credit = 0, message = "", until, evidence } = {}) {
  const out = { outcome, credit, message }
  if (until) out.until = until
  if (evidence) out.evidence = evidence
  return out
}

/** 纯函数：把额度响应判定为活动状态。bill 为 /1/right/bill 的当日赠送实证（可缺省）。 */
export function evaluateActivity(data, now = Date.now(), bill = null) {
  const evidence = todayClaimEvidence(data, now)
  const credit = num(data?.current_credits ?? data?.availablePoints ?? 0)
  const nextGrantAt = num(data?.next_grant_at ?? data?.nextGrantAt ?? 0)
  if (evidence) {
    return verdict("done", {
      credit: evidence.credit,
      message: evidence.credit > 0
        ? `今日已领取 ${evidence.credit} 积分（服务端流水实证：${evidence.source}）`
        : `今日已领取（服务端实证：${evidence.source}，服务端未报点数）`,
      evidence,
      until: nextBeijingMidnight(now),
    })
  }
  // 每日赠送由服务端自动发放（官网实证无领取端点）：todayGifted>0 即当日已发放的实证。
  // BUG #85：布尔 true 只证明「今日有发放」，不证明点数——credit=0 + 未报点数文案，绝不编造 1。
  const giftedRaw = bill?.todayGifted ?? bill?.today_gifted ?? 0
  const gifted = giftedRaw === true ? 0 : num(giftedRaw)
  if (giftedRaw === true || gifted > 0) {
    return verdict("done", {
      credit: gifted,
      message: gifted > 0
        ? `今日已自动发放 ${gifted} 积分（服务端 /1/right/bill todayGifted 实证）`
        : "今日已自动发放（服务端 /1/right/bill todayGifted 实证，服务端未报点数）",
      evidence: { source: "field:bill.todayGifted", credit: gifted },
      until: nextBeijingMidnight(now),
    })
  }
  // 本渠道没有每日签到活动/领取端点、响应里也没有"今日已领"字段：如实报 inactive
  // （宿主显示「当前没有签到活动 · magpie 稍后再试」），不把「活动存在」谎报成「已发放」，
  // 也不误报 captcha（那会让宿主显示「需要验证码，请在它自己的 App 里签到」，BUG #77）。
  // 不带 until：让宿主当天稍后重试，一旦流水出现今日入账立即升级 done。
  // BUG #94：厂商 epoch 可能是秒（契约 §P4.3 的 <1e11 判定，todayClaimEvidence 也已兼容秒）；
  // 直接 new Date(秒) 会把下次发放日期显示成 1970。归一到毫秒再格式化。
  const grantMs = nextGrantAt > 0 && nextGrantAt < 1e11 ? nextGrantAt * 1000 : nextGrantAt
  const nextText = grantMs ? new Date(grantMs).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : "见官网"
  return verdict("inactive", {
    credit: 0,
    message: `本渠道暂无每日签到活动：积分按月自动发放（下次 ${nextText}），当前积分 ${credit}。官网如出现可领活动请手动领取。`,
  })
}

/** 供 magpie auth.checkin(getAuth) 钩子调用。 */
export async function checkinStatus(getAuth, { fetcher } = {}) {
  let auth
  try { auth = await getAuth() } catch { return verdict("inactive", { message: "未登录" }) }
  const authKey = auth?.key || auth?.access || ""
  if (!authKey) return verdict("inactive", { message: "未登录" })
  let credential
  try { credential = JSON.parse(String(authKey)) } catch { return verdict("inactive", { message: "凭据格式异常" }) }
  // JSON "null" 能解析成功但取属性会崩（BUG #70）：可选链兜住。
  if (!credential?.utdId) return verdict("inactive", { message: "凭据缺少设备标识" })
  // BUG #82：传输随实例——把本工厂注入的 fetcher 挂到凭据上，harness 按账号取用。
  if (typeof fetcher === "function") credential.fetcher = fetcher
  try {
    const data = await readCreditActivity(credential)
    // 当日赠送实证 best-effort：bill 读失败不否定 usage 流水证据，也不把整单报 failed。
    let bill = null
    try { bill = await readDailyBill(credential) } catch { bill = null }
    return evaluateActivity(data, Date.now(), bill)
  } catch (error) {
    return verdict("failed", { message: `活动状态暂不可用：${String(error?.message || error)}` })
  }
}

/** 供 auth.action({id:"claim-gift"}) 调用：领取 AI 会员赠送（一次性活动，幂等）。 */
// BUG #81：并发双击共享同一上游请求——服务端幂等不代表本地该重复 POST。
// BUG #115（battle-tested P2）：单飞 Map 必须挂 globalThis。宿主隔离加载两份模块副本
// （网关 chat 与 GUI 模型测试各一份），模块级 Map 不共享 → 跨副本并发领取实测打出 2 次上游 POST。
// 与 index.mjs 的 models/usage 缓存同一做法：Symbol.for 进程级键。
const claimInflight = globalThis[Symbol.for("magpie.kbot.claim")] ??= new Map()
export async function claimGiftStatus(getAuth, { signal, fetcher } = {}) {
  let auth
  try { auth = await getAuth() } catch { return { message: "未登录，请先在插件页登录" } }
  const authKey = auth?.key || auth?.access || ""
  if (!authKey) return { message: "未登录，请先在插件页登录" }
  let credential
  try { credential = JSON.parse(String(authKey)) } catch { return { message: "凭据格式异常，请重新登录" } }
  if (!credential?.utdId) return { message: "凭据缺少设备标识，请重新登录" }
  if (typeof fetcher === "function") credential.fetcher = fetcher
  const claimKey = `${credential.utdId || ""}#${credential.userId || ""}`
  if (claimInflight.has(claimKey)) {
    const shared = await claimInflight.get(claimKey)
    // BUG #101（#69 同款）：首个调用方取消会污染共享结果——本调用方没被取消就独立重发，
    // 不把别人的「已取消」当自己的领取失败。
    if (!shared?.cancelled || signal?.aborted) return shared
  }
  const task = (async () => {
    try {
      const r = await claimMemberGift(credential, { signal })
      if (r.status === "CLAIMED") {
        return { message: r.days > 0 ? `已领取 AI 会员赠送 ${r.days} 天` : "领取成功（服务端未报天数）" }
      }
      if (r.status === "ALREADY_CLAIMED") return { message: "该赠送已领取过（服务端：ALREADY_CLAIMED）" }
      if (r.status === "NOT_STARTED") return { message: "活动尚未开始（服务端：NOT_STARTED）" }
      if (r.status === "NOT_ELIGIBLE" || r.status === "NOT_MEMBER" || r.status === "NOT_PURCHASED_BEFORE_LAUNCH") {
        return { message: `不符合领取条件（服务端：${r.status}${r.reason ? " · " + r.reason : ""}）` }
      }
      return { message: `服务端返回未知状态：${r.status || "(空)"}${r.reason ? " · " + r.reason : ""}` }
    } catch (error) {
      // 宿主取消不是领取失败：打标让共享的未取消调用方独立重发（BUG #101）。
      if (signal?.aborted) return { message: "已取消", cancelled: true }
      return { message: `领取失败：${String(error?.message || error)}` }
    } finally {
      claimInflight.delete(claimKey)
    }
  })()
  claimInflight.set(claimKey, task)
  return task
}
