import { createHash, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { HARNESS_CHAT_PATH, HARNESS_MODELS_PATH, signRequest } from "./signer.mjs"
import { wsgDecrypt, wsgEncrypt } from "./wsg.mjs"

const MANIFEST = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
const PROVIDER = MANIFEST.magpie.providers[Object.keys(MANIFEST.magpie.providers)[0]]
const WEBSITE = PROVIDER.website.replace(/\/+$/, "")
const HARNESS_ORIGIN = new URL(PROVIDER.api).origin
const MEMBER_ORIGIN = PROVIDER.memberApi.replace(/\/+$/, "")
const BIZ_ID = "ai_browser"

const TTFB_MS = 45_000
const IDLE_MS = 60_000

// 契约铁律 3：优先用宿主注入的 options.fetch（便于测试/自定义传输），未注入时回落全局 fetch。
let injectedFetch = null
// BUG #82：传输归实例——账号对象携带本工厂注入的 fetcher；模块级 injectedFetch 只作
// 旧测试/直调兜底。工厂不再 configureFetch 全局覆盖，多实例互不串扰。
export function fetchOf(account) {
  return typeof account?.fetcher === "function" ? account.fetcher : (injectedFetch || globalThis.fetch)
}
export function configureFetch(fn) {
  injectedFetch = typeof fn === "function" ? fn : null
}
export const httpFetch = (...args) => (injectedFetch ?? globalThis.fetch)(...args)
const META_MS = 20_000
// 请求整体上限：慢速滴流（每帧间隔小于空闲阈值）不会触发看门狗，只能靠总时长兜底。
// BUG #109：流式与非流式都必须有这个上限（battle-tested L14：idle 被真实帧续期就没有总时长上限）。
export const TOTAL_MS = 600_000

// 真实上游用这些文案表示登录态失效；命中后宿主应标 signIn:expired 让用户重登。
// 网络层失败（超时/ECONNREFUSED/代理错）绝不在此列，避免误标（KNOWN_ISSUES 陷阱 #84/#85）。
// BUG #100：裸"登录态"过宽——"登录态正常/有效"等肯定句会被误判 401 expired，
// 必须锚定失败语境词；HTTP 401 本身仍由状态码分支兜底标 expired，不漏真实失效。
const AUTH_FAILURE_RE = /签名验证失败|鉴权失败|缺失\s*utdid|need\s*login|登录态(已)?(失效|过期|无效|异常|错误|不存在|不可用|丢失|校验失败|已退出)|登录已失效|登录已过期|AUTH_FAILED|NEED_LOGIN|token.{0,12}(expired|invalid)|未登录/i

// 额度/余额耗尽类文案：这类 429 不该被网关指数重试，否则会放大成 30–50s 挂死（技能 A3）。
// BUG #103：裸 insufficient 会把 "insufficient permissions/storage" 误标余额耗尽——
// 必须搭配额度语义词（credit/quota/balance/token/funds/budget/limit），中文三词保持宽匹配。
const INSUFFICIENT_RE = /余额不足|积分不足|额度不足|次数不足|insufficient.{0,24}(credit|quota|balance|token|fund|budget|limit|points)|exceeded.{0,20}(quota|credit)|quota.{0,10}exceeded|credit.{0,10}exceeded|out of (credit|quota|balance)|not enough (credit|token|quota|balance|point)/i

// BUG #108（契约 §6 铁律 7）：「model access token invalid / model token expired」是模型级无权，
// 必须 403/404 只搁置该模型；裸 token.{expired|invalid} 会把整账号标 expired，触发全账号 failover。
// 排除只在「token 前 ≤24 字出现模型/套餐限定词」时生效，真实「user token invalid / token expired」仍标 401。
const MODEL_SCOPE_RE = /(model|premium|subscription|paid|entitlement|plan|tier|quota).{0,24}token|token.{0,16}(for this model|model not)/i

export function isAuthFailure(text) {
  const value = String(text ?? "")
  if (MODEL_SCOPE_RE.test(value)) return false
  return AUTH_FAILURE_RE.test(value)
}

export function isInsufficient(text) {
  return INSUFFICIENT_RE.test(String(text ?? ""))
}

/**
 * 上游挂起兜底：Promise.race 实现，不依赖会被宿主吞掉的 AbortSignal（陷阱 #91）。
 * 超时时主动 abort 底层 controller：只 race 不 abort 会让已超时的请求继续占用连接和额度（BUG #57）。
 */
export async function withTimeout(promise, ms, message, status = 504, controller) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { controller?.abort() } catch {}
      reject(Object.assign(new Error(message), { status }))
    }, ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** 把宿主 signal 与内部超时 controller 合并；宿主不传 signal 时直接返回内部 signal。 */
function mergeSignal(signal, controller) {
  return signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
}

/**
 * 用 serviceTicket + uid + nickname 现算一组 wg 三元组（AES-CBC 包 wg + md5 派生 sign，见 wsg.mjs）。
 *
 * 2026-12-24 实测（逆向记录见 kb-re2/FINDINGS.md）：
 *   - 本机导入落盘的 kpsWg/signWg/vcode 会**过期**：导入约十几分钟后同一凭据返回
 *     `403 {"errorCode":"10007","errorMsg":"need login!"}`（目录 / 账单 / chat 全部 403）。
 *   - 用凭据里仍在的 serviceTicket 现算一组新 wg（vcode = 当前毫秒）立即 200：
 *     同一 utdId、同一 uid，只换 wg 三元组即可续命。
 *   - 设备轮换（新 utdId + 新 wg）同样 200，但 `/1/right/bill` 的 balance 仍是账号级 0——
 *     说明额度绑定账号而不是设备，轮换设备拿不到新额度（这条已排除，别再试）。
 *
 * 因此策略是「先信落盘三元组，过期再自愈」：平时不覆盖厂商签发的值，
 * 只有收到鉴权类错误才用 ticket 现算一次重试（见 withWgRetry）。
 */
export function wgMint(account) {
  const nickname = account?.nickname ?? ""
  const vcode = String(Date.now())
  const kpsWg = wsgEncrypt(`token=${account.serviceTicket}&uid=${account.userId}&nickname=${nickname}`)
  const source = `${vcode.slice(0, 5)}${account.serviceTicket}${account.userId}${nickname}${vcode.slice(-1)}`
  const signWg = wsgEncrypt(createHash("md5").update(source, "utf8").digest("hex").toUpperCase())
  return { kpsWg, signWg, vcode }
}

export function wgOf(account) {
  // 本机导入的凭据带上游签发的真实 wg 三元组——优先原样使用，禁止用逆向算法覆盖。
  if (account.kpsWg && account.signWg && account.vcode) {
    return { kpsWg: account.kpsWg, signWg: account.signWg, vcode: account.vcode }
  }
  if (!account.serviceTicket || !account.userId) {
    return { kpsWg: account.kpsWg, signWg: account.signWg, vcode: account.vcode }
  }
  // 扫码登录路径：只有 ticket/uid，没有签发好的 wg，按公开协议现算。
  return wgMint(account)
}

// 鉴权类文案：wg 过期的实测表现就是 `need login!`（403/10007），也可能是 401 或签名失败。
const WG_EXPIRED_RE = /NEED_LOGIN|need login|签名验证失败|鉴权失败|登录态(已)?(失效|过期|无效)|未登录/i

/** 只有「有 ticket 可现算 + 这次还没现算过 + 错误确实是鉴权类」才值得重试。 */
export function wgRetryable(account, error) {
  if (!account?.serviceTicket || !account?.userId) return false
  if (account.wgMinted) return false
  const status = Number(error?.status)
  if (status !== 401 && status !== 403) return false
  return WG_EXPIRED_RE.test(String(error?.message ?? "")) || error?.signIn === "expired" || status === 401
}

/**
 * wg 过期自愈：先按原三元组跑，鉴权失败就用 ticket 现算一组重试一次。
 * 只对鉴权类错误重试——POST chat 在鉴权失败时并未进入计费，重发安全；
 * 其它错误（超时/5xx/模型不存在）绝不重发，避免双倍计费。
 */
async function withWgRetry(account, run) {
  try {
    return await run(account)
  } catch (error) {
    if (!wgRetryable(account, error)) throw error
    return await run({ ...account, ...wgMint(account), wgMinted: true })
  }
}

function accountQuery(account, requestId) {
  return new URLSearchParams({
    biz_id: BIZ_ID,
    pr: "ucpro",
    fr: "win",
    device: "pc",
    chat_client: "h5",
    uc_param_str: "utmtpcsnnnvebipfdnprfrtqla",
    bi: "999",
    la: "zh-CN",
    mt: "",
    pf: "5001",
    ut: account.utdId,
    ve: "7.6.0.1089",
    pc: "",
    sn: "",
    nn: "",
    dn: "",
    tq: "",
    uid: account.userId,
    req_id: requestId,
    entry: "quark_work_chat",
  })
}

function signedHeaders(account, { sign, timestamp, accept }) {
  const wg = wgOf(account)
  return {
    accept,
    "content-type": "application/json",
    authorization: "Bearer no-auth",
    "user-agent": "OpenAI/JS 6.26.0",
    "x-u-kps-wg": wg.kpsWg,
    "x-u-sign-wg": wg.signWg,
    "x-u-vcode": wg.vcode,
    "x-ai-ts": timestamp,
    "x-ai-sign": sign,
  }
}

function chatRequestBody({ model, messages, stream, extra, sessionId }) {
  const now = Date.now()
  const requestId = randomUUID()
  return {
    requestId,
    body: {
      model,
      messages,
      stream,
      stream_options: { include_usage: true },
      store: false,
      session_id: sessionId || randomUUID(),
      query_id: randomUUID(),
      job_id: "",
      task_id: "",
      scene: "chat",
      pr: "qwen",
      fr: "win",
      ext: {
        query_index: 1,
        initiate_type: "user",
        raw_query: messages[messages.length - 1]?.content ?? "",
        attachment: [],
      },
      request_id: requestId,
      turn_id: requestId,
      ...extra,
      client_ts: now,
    },
  }
}

export function parseErrorPayload(text) {
  try {
    const json = JSON.parse(text)
    let message = ""
    if (json.errorCode || json.errorMsg) message = json.errorMsg || `上游错误 ${json.errorCode}`
    else if (json.msg && json.success === false) message = json.msg
    else if (json.error?.message) message = json.error.message
    // BUG #86：上游 401 常见错误体只有 {"message":"NEED_LOGIN"}，原先漏读导致 signIn 丢失。
    else if (json.message) message = json.message
    if (!message) return null
    const error = new Error(isAuthFailure(message) ? `${message}；请在插件里重新登录` : message)
    if (MODEL_SCOPE_RE.test(message)) {
      // BUG #108：模型级无权/套餐不足只搁置该模型，宿主用 403 不触发账号 failover（契约 §6）。
      // 判断只对 message 做，不让 errorCode 拼接串味；真鉴权（user token invalid）走 401。
      error.status = 403
      error.signIn = "kept"
    } else if (isAuthFailure(`${json.errorCode || ""} ${message}`)) {
      error.status = 401
      error.signIn = "expired"
    }
    // 余额/额度不足不止出现在 HTTP 429：200 错误体、400、SSE 帧里也会出现。
    // 必须在这里就标 insufficient，上层才不会对该账号指数重试（契约 §A3，避免 30–50s 挂死）。
    if (isInsufficient(message)) error.insufficient = true
    return error
  } catch {}
  return null
}

// BUG #105（契约 §P3.5）：只读 GET 的连接层失败有界重试一次（250ms，仅 ENOTFOUND/ECONNREFUSED/ECONNRESET）。
// POST/超时/取消/HTTP 错误绝不重试（重发 chat = 双倍计费）。
const CONNECTION_RETRY_CODES = new Set(["ENOTFOUND", "ECONNREFUSED", "ECONNRESET"])
const connectionCode = (error) => error?.code || error?.cause?.code || error?.cause?.cause?.code

// BUG #107（契约 O9）：Retry-After 数字透传封顶 / HTTP-date 换算 clamp / 缺失非法回退默认；
// 数字串不走 Date.parse（否则 "120" 会被当日期），宿主拿到超大秒数会挂死。
const RETRY_AFTER_CAP = 600
function parseRetryAfter(raw, fallback = 5) {
  if (raw == null) return fallback
  const text = String(raw).trim()
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const n = Number(text)
    return Number.isFinite(n) && n > 0 ? Math.min(n, RETRY_AFTER_CAP) : fallback
  }
  const ms = Date.parse(text)
  if (!Number.isFinite(ms)) return fallback
  return Math.max(0, Math.min(RETRY_AFTER_CAP, Math.ceil((ms - Date.now()) / 1000))) || fallback
}

async function listModelsRaw(account) {
  const attempt = async () => {
  const requestId = randomUUID()
  const request = signRequest({ method: "GET", path: HARNESS_MODELS_PATH, ut: account.utdId, bizId: BIZ_ID, reqId: requestId })
  const modelsController = new AbortController()
  const response = await withTimeout(
    fetchOf(account)(`${HARNESS_ORIGIN}${HARNESS_MODELS_PATH}?${accountQuery(account, requestId)}`, {
      headers: signedHeaders(account, { sign: request.sign, timestamp: request.timestamp, accept: "application/json" }),
      signal: modelsController.signal,
    }),
    META_MS,
    `模型目录请求超时（${META_MS}ms）`,
    504,
    modelsController,
  )
  // BUG #93：META_MS 原先只覆盖握手；headers 200 后 body 永久 stall 会挂死整个读取。
  // body 读取纳入同一超时与 controller，超时真正断开连接。
  const text = await withTimeout(response.text(), META_MS, `模型目录响应读取超时（${META_MS}ms）`, 504, modelsController)
  let json
  try { json = JSON.parse(text) } catch {
    // BUG #86：非 JSON 的 HTTP 错误体（如 401 denied）必须在解析失败处就带状态码，
    // 否则会在到达下方错误分支前丢成裸 Error，宿主看到 502 且不提示重登。
    if (!response.ok) {
      throw Object.assign(new Error(`模型目录读取失败 HTTP ${response.status}：${text.slice(0, 120)}`), {
        status: response.status,
        ...(response.status === 401 ? { signIn: "expired" } : {}),
      })
    }
    throw new Error(`模型目录响应无法解析：${text.slice(0, 120)}`)
  }
  if (!response.ok || json.success === false || json.errorCode) {
    const err = parseErrorPayload(text)
    if (err) {
      err.status = err.status || response.status
      if (err.status === 401) err.signIn = "expired"
      throw err
    }
    // BUG #86：非 JSON / 无识别字段的错误体也必须带真实状态码，401 标 expired，
    // 否则宿主收到 502 且不提示重新登录。
    throw Object.assign(new Error(json.errorMsg || json.message || `模型目录读取失败 HTTP ${response.status}`), {
      status: response.status,
      ...(response.status === 401 ? { signIn: "expired" } : {}),
    })
  }
  // BUG #121：目录形状必须守卫。原先 rows 未校验数组、filter 里直接读 item.show：
  // 厂商目录混入一个 null 项就抛 TypeError，被 modelsFor 的 catch 吞掉后整份真实目录被丢弃，
  // 静默换成硬编码兜底列表（实测 vendorRows 3→0）——用户能选的模型凭空消失/多出上游没有的。
  // 坏行只该跳过这一行，非数组只该当作空目录，绝不能连坐整份目录。
  const rawRows = json.data?.models
  const rows = Array.isArray(rawRows) ? rawRows : []
  // 上游目录有重复 id（实测 qwen3.8-flash 出现两次），按模型 id 去重，保留第一条。
  const seen = new Set()
  return rows.filter((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false
    if (item.show === false || typeof item.model !== "string" || !item.model || seen.has(item.model)) return false
    seen.add(item.model)
    return true
  })
  }
  try {
    return await attempt()
  } catch (error) {
    if (!CONNECTION_RETRY_CODES.has(connectionCode(error))) throw error
    await new Promise((resolve) => setTimeout(resolve, 250))
    return attempt()
  }
}

/** 目录读取的 wg 过期自愈外壳（见 withWgRetry）。 */
export async function listModels(account) {
  return withWgRetry(account, (acc) => listModelsRaw(acc))
}

/**
 * 第一阶段：发起上游请求并确认拿到可用的 SSE 流。
 * 关键点——鉴权/签名/业务错误必须在构造 Response 之前抛出，
 * 否则流式 loader 一旦返回 200 就只能把错误当正文吞掉（BUG：上游错误被伪装成模型回复）。
 */
async function openChatStreamRaw(account, { model, messages, extra = {}, signal, timeoutMs, sessionId } = {}) {
  const { requestId, body } = chatRequestBody({ model, messages, stream: true, extra, sessionId })
  const bodyText = JSON.stringify(body)
  const request = signRequest({ method: "POST", path: HARNESS_CHAT_PATH, ut: account.utdId, bizId: BIZ_ID, reqId: requestId, bodyText })
  const budget = Number(timeoutMs) > 0 ? Number(timeoutMs) : TTFB_MS
  // 首字节超时：上游挂起不能无限等。用 Promise.race 而非 AbortSignal.timeout，
  // 因为 magpie 宿主传入的 fetchImpl 会吞 signal（KNOWN_ISSUES 陷阱 #91）。
  // 内部 controller 保证 TTFB 超时时真正断开上游连接，宿主 signal 也并入（取消/超时任一触发即 abort）。
  const ttfbController = new AbortController()
  const fetchPromise = fetchOf(account)(`${HARNESS_ORIGIN}${HARNESS_CHAT_PATH}?${accountQuery(account, requestId)}`, {
    method: "POST",
    headers: signedHeaders(account, { sign: request.sign, timestamp: request.timestamp, accept: "text/event-stream" }),
    body: bodyText,
    signal: mergeSignal(signal, ttfbController),
  })
  const response = await withTimeout(fetchPromise, budget, `上游首字节超时（${budget}ms）`, 504, ttfbController)
  if (!response.ok) {
    // BUG #93：错误体读取也要有界，stall 时按空体走状态码分支而不是永久挂起。
    const text = await withTimeout(response.text(), 5_000, "上游错误体读取超时（5000ms）", 504, ttfbController).catch(() => "")
    const err = parseErrorPayload(text) || new Error(`请求失败 HTTP ${response.status}：${text.slice(0, 200)}`)
    err.status = err.status || response.status
    // BUG #86：401 无论错误体长什么样都是真实鉴权失败，必须显式带 signIn 供宿主提示重登。
    if (err.status === 401) err.signIn = "expired"
    // 429 带余额不足文案时标记出来，上层据此加 Retry-After 并阻止指数重试。
    if (response.status === 429) {
      err.status = 429
      err.retryAfter = parseRetryAfter(response.headers.get("retry-after"))
      err.insufficient = isInsufficient(text)
    }
    throw err
  }
  const contentType = response.headers.get("content-type") || ""
  if (!contentType.includes("text/event-stream")) {
    // BUG #95：#93 的漏网点——200 + 非 SSE content-type 的错误体读取同样要有界，
    // body stall 时按空体走 502 分支而不是永久挂起。
    const text = await withTimeout(response.text(), 5_000, "上游错误体读取超时（5000ms）", 504, ttfbController).catch(() => "")
    const err = parseErrorPayload(text) || new Error(text.slice(0, 300) || "请求失败：上游返回非 SSE")
    err.status = err.status || 502
    throw err
  }
  return response
}

/** 开流的 wg 过期自愈外壳：鉴权失败时用 ticket 现算一组重试一次（未计费，安全）。 */
export async function openChatStream(account, opts = {}) {
  return withWgRetry(account, (acc) => openChatStreamRaw(acc, opts))
}

/**
 * 第二阶段：消费 SSE 流。
 * - onFrame(delta)：原始 delta 透传（含 tool_calls / reasoning，绝不丢帧）
 * - onDelta(text)：仅正文便利回调
 * - 空闲看门狗：首字节之后上游挂起会按 504 中断，不会永久占用连接（技能 C4）
 * 返回 { usage, finishReason, toolCalls, text }
 */
export async function consumeChatStream(response, { onFrame, onDelta, signal, idleMs, totalMs } = {}) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const budget = Number(idleMs) > 0 ? Number(idleMs) : IDLE_MS
  const total = Number(totalMs) > 0 ? Number(totalMs) : 0
  const deadline = total ? Date.now() + total : 0
  let buffer = ""
  let usage = null
  let finishReason = null
  let text = ""
  let reasoning = ""
  const toolCalls = new Map()
  let finished = false
  // 上游读到 EOF 才算排干；提前 [DONE]/中止时必须 cancel，否则这条连接不会还给连接池。
  let drained = false

  // 空闲看门狗只由「真实 data: 帧」续期：keepalive/注释/空行不续期，避免假活（契约 C4）。
  // lastDataAt 记录最后一次真实数据时刻；每次等待取 min(空闲剩余, 总时长剩余)。
  let lastDataAt = Date.now()
  const timeoutError = (totalRemaining, idleRemaining) => {
    const message = totalRemaining <= idleRemaining ? `上游总时长超时（${total}ms）` : `上游流空闲超时（${budget}ms）`
    return Object.assign(new Error(message), { status: 504 })
  }
  const read = () => {
    const now = Date.now()
    const totalRemaining = deadline ? deadline - now : Infinity
    const idleRemaining = budget - (now - lastDataAt)
    const wait = Math.min(idleRemaining, totalRemaining)
    if (wait <= 0) return Promise.reject(timeoutError(totalRemaining, idleRemaining))
    let timer
    let onAbort
    // 超时只 reject、绝不在此 cancel：cancel 会把挂起的 read() 以 {done:true} 解决，
    // 让 Promise.race 抢先拿到正常 EOF，超时错误永远不生效（BUG #52：错误被伪装成空成功）。
    const slow = new Promise((_, reject) => {
      timer = setTimeout(() => reject(timeoutError(totalRemaining, idleRemaining)), wait)
    })
    // 宿主取消则相反：主动 cancel 让 read() 以 done 结束，循环保留已收数据后退出。
    if (signal) {
      if (signal.aborted) reader.cancel().catch(() => {})
      else {
        onAbort = () => reader.cancel().catch(() => {})
        signal.addEventListener("abort", onAbort, { once: true })
      }
    }
    return Promise.race([reader.read(), slow]).finally(() => {
      clearTimeout(timer)
      if (onAbort) signal.removeEventListener("abort", onAbort)
    })
  }

  // 单行 SSE 处理（循环与 EOF 冲刷共用，BUG #90）。
  const handleLine = (raw) => {
    const line = raw.replace(/\r$/, "").trim()
    if (!line || line.startsWith(":") || !line.startsWith("data:")) return
    const payload = line.slice(5).trim()
    lastDataAt = Date.now()
    if (payload === "[DONE]") { finished = true; return }
    let frame
    try { frame = JSON.parse(payload) } catch { return }
    if (frame.errorCode || frame.error) {
      const msg = frame.errorMsg || frame.error?.message || `上游错误 ${frame.errorCode}`
      const err = new Error(msg)
      if (isAuthFailure(msg)) { err.status = 401; err.signIn = "expired" }
      if (isInsufficient(msg)) err.insufficient = true
      throw err
    }
    if (frame.usage) usage = frame.usage
    const choice = frame.choices?.[0]
    if (choice?.finish_reason && choice.finish_reason !== "null") finishReason = choice.finish_reason
    const delta = choice?.delta
    if (!delta) return
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const slot = Number(call?.index) || 0
        const current = toolCalls.get(slot) || { id: "", type: "function", function: { name: "", arguments: "" } }
        if (call.id) current.id = call.id
        if (call.type) current.type = call.type
        if (call.function?.name) current.function.name += call.function.name
        if (call.function?.arguments) current.function.arguments += call.function.arguments
        toolCalls.set(slot, current)
      }
    }
    if (typeof delta.content === "string" && delta.content) {
      text += delta.content
      if (!onFrame) onDelta?.(delta.content)
    }
    // 思维链单独累计：非流式响应靠它回 reasoning_content，不能被当作正文混进 content。
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content) reasoning += delta.reasoning_content
    onFrame?.(delta)
  }

  try {
    while (!finished) {
      if (signal?.aborted) break
      if (deadline && Date.now() > deadline) {
        throw Object.assign(new Error(`上游总时长超时（${total}ms）`), { status: 504 })
      }
      const { done, value } = await read()
      // 取消导致的 done 不算排干，finally 仍会 cancel 释放连接。
      if (done) { if (!signal?.aborted) drained = true; break }
      buffer += decoder.decode(value, { stream: true })
      let index
      while ((index = buffer.indexOf("\n")) >= 0) {
        const raw = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        handleLine(raw)
        if (finished) break
      }
    }
    // BUG #90：EOF 时残留 buffer（末帧无结尾换行符）必须冲刷消费，
    // 否则最后一帧的正文/finish_reason/usage 被静默丢弃（宿主记 0 token）。
    if (!finished && !signal?.aborted) {
      buffer += decoder.decode()
      if (buffer) handleLine(buffer)
    }
  } catch (error) {
    // 宿主取消优先于超时：取消与看门狗竞态时保留已收数据正常返回，不把 504 抛给已断开的客户端。
    if (!signal?.aborted) throw error
  } finally {
    // 提前 [DONE]/中止/抛错时排空或作废底层 body，避免每条请求漏一条连接。
    if (!drained) { try { await reader.cancel() } catch {} }
    try { reader.releaseLock() } catch {}
  }
  const assembled = toolCalls.size
    ? [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => call)
    : null
  return { usage, finishReason, toolCalls: assembled, text, reasoning }
}

/** 兼容旧调用方：一次性打开 + 消费。非流式请求给总时长上限，防止慢速滴流把请求挂死。 */
export async function chat(account, opts) {
  const response = await openChatStream(account, opts)
  return consumeChatStream(response, {
    onDelta: opts.onDelta,
    // signal 必须一并透传：宿主取消/客户端断开后要能中止消费并释放连接，
    // 否则非流式请求只能等上游读完或总时长超时（BUG #51）。
    signal: opts.signal,
    idleMs: opts.idleMs,
    totalMs: opts.totalMs || TOTAL_MS,
  })
}

/**
 * 积分活动：读取会员中心的额度/积分流水原始响应。
 * 活动状态必须来自服务端流水实证，禁止把静态奖励规则或本地日期当"已发放"。
 */
export async function readCreditActivity(account) {
  const data = await readUsage(account)
  return data
}

async function readUsageRaw(account, { signal } = {}) {
  const wg = wgOf(account)
  const query = new URLSearchParams({
    fr: "win",
    kps_wg: wg.kpsWg,
    sign_wg: wg.signWg,
    vcode: wg.vcode,
    uc_param_str: "utmtpcsnnnvebipfdnprfrtqla",
    pr: "ucpro",
    ve: "7.6.0.1089",
    mt: "",
    ut: account.utdId,
    _ch: "home",
    fetch_identity: "true",
  })
  const usageController = new AbortController()
  const response = await withTimeout(
    fetchOf(account)(`${MEMBER_ORIGIN}/1/right/credit/usage?${query}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-u-content-encoding": "wg",
        origin: WEBSITE,
        referer: `${WEBSITE}/`,
        "user-agent": "Mozilla/5.0 QuarkPC/7.6.0.1089",
      },
      body: wsgEncrypt("{}"),
      signal: mergeSignal(signal, usageController),
    }),
    META_MS,
    `额度请求超时（${META_MS}ms）`,
    504,
    usageController,
  )
  // BUG #93：body 读取纳入同一超时，headers 后 stall 不再挂死。
  const text = await withTimeout(response.text(), META_MS, `额度响应读取超时（${META_MS}ms）`, 504, usageController)
  // HTTP 层失败必须带真实状态码抛出（BUG #75）：401 非 JSON 体原先被当「响应无法解析」，
  if (!response.ok) {
    throw Object.assign(new Error(`额度请求失败 HTTP ${response.status}：${text.slice(0, 120)}`), { status: response.status })
  }
  let plain = text
  try { plain = wsgDecrypt(text) } catch {}
  let json
  try { json = JSON.parse(plain) } catch { throw new Error("额度响应无法解析") }
  // 成功码实测可能缺失或为 0/200/2000000；只把明确的失败码当失败。
  const code = Number(json.code)
  if (Number.isFinite(code) && code !== 0 && code !== 200 && code !== 2000000) {
    throw new Error(json.msg || `额度读取失败 ${code}`)
  }
  return json.data ?? {}
}

/** 额度读取的 wg 过期自愈外壳。 */
export async function readUsage(account, opts = {}) {
  return withWgRetry(account, (acc) => readUsageRaw(acc, opts))
}

/**
 * 每日赠送实证：POST /1/right/bill（与 chat 同签名链，官网 4848.js 实证）。
 * 响应 data.data.todayGifted 是服务端当日实际赠送积分——只读实证，不是领取动作。
 */
export async function readDailyBill(account, { signal } = {}) {
  const requestId = randomUUID()
  const bodyText = JSON.stringify({ need_daily: true, utdid: account.utdId })
  const request = signRequest({ method: "POST", path: "/1/right/bill", ut: account.utdId, bizId: BIZ_ID, reqId: requestId, bodyText })
  const billController = new AbortController()
  const response = await withTimeout(
    fetchOf(account)(`${HARNESS_ORIGIN}/1/right/bill?${accountQuery(account, requestId)}`, {
      method: "POST",
      headers: signedHeaders(account, { sign: request.sign, timestamp: request.timestamp, accept: "application/json" }),
      body: bodyText,
      signal: mergeSignal(signal, billController),
    }),
    META_MS,
    `每日赠送读取超时（${META_MS}ms）`,
    504,
    billController,
  )
  // BUG #93：body 读取纳入同一超时，headers 后 stall 不再挂死。
  const text = await withTimeout(response.text(), META_MS, `每日赠送响应读取超时（${META_MS}ms）`, 504, billController)
  if (!response.ok) {
    throw Object.assign(new Error(`每日赠送读取失败 HTTP ${response.status}：${text.slice(0, 120)}`), { status: response.status })
  }
  let json
  try { json = JSON.parse(text) } catch { throw new Error("每日赠送响应无法解析") }
  if (json.success === false || json.errorCode) {
    throw parseErrorPayload(text) || new Error(json.errorMsg || json.message || "每日赠送读取失败")
  }
  return json.data?.data ?? json.data ?? {}
}

/**
 * AI 会员赠送领取（官网 4968/9611.js 实证的一次性活动，幂等 ALREADY_CLAIMED）。
 * PC 通道：query 带 wg 三元组，body WSG 加密 + text/plain + x-u-content-encoding: wg。
 * 成功码 2000000；data.status ∈ CLAIMED / ALREADY_CLAIMED / NOT_STARTED / NOT_MEMBER / NOT_PURCHASED_BEFORE_LAUNCH。
 * 只返回服务端事实（status/days/reason），不编造天数。
 */
export async function claimMemberGift(account, { signal } = {}) {
  const wg = wgOf(account)
  const query = new URLSearchParams({
    uc_param_str: "frpfvepcntnwprutsscp",
    pr: "ucpro",
    fr: "pc",
    kps_wg: wg.kpsWg,
    sign_wg: wg.signWg,
    vcode: wg.vcode,
  })
  const bodyText = JSON.stringify({ req_id: randomUUID(), client: {}, data: {} })
  const claimController = new AbortController()
  const response = await withTimeout(
    fetchOf(account)(`${MEMBER_ORIGIN}/api/v1/activity/ai-member/gift/claim?${query}`, {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "x-u-content-encoding": "wg",
        origin: WEBSITE,
        referer: `${WEBSITE}/`,
        "user-agent": "Mozilla/5.0 QuarkPC/7.6.0.1089",
      },
      body: wsgEncrypt(bodyText),
      signal: mergeSignal(signal, claimController),
    }),
    META_MS,
    `领取请求超时（${META_MS}ms）`,
    504,
    claimController,
  )
  // BUG #93：body 读取纳入同一超时，headers 后 stall 不再挂死。
  const text = await withTimeout(response.text(), META_MS, `领取响应读取超时（${META_MS}ms）`, 504, claimController)
  if (!response.ok) {
    throw Object.assign(new Error(`领取请求失败 HTTP ${response.status}：${text.slice(0, 120)}`), { status: response.status })
  }
  let plain = text
  try { plain = wsgDecrypt(text) } catch {}
  let json
  try { json = JSON.parse(plain) } catch { throw new Error("领取响应无法解析") }
  const code = Number(json.code)
  if (Number.isFinite(code) && code !== 0 && code !== 200 && code !== 2000000) {
    throw new Error(json.msg || json.message || `领取失败 ${json.code}`)
  }
  const data = json.data ?? {}
  const days = Number(data.days)
  return {
    status: String(data.status ?? ""),
    days: Number.isSafeInteger(days) && days > 0 ? days : 0,
    reason: String(data.reason ?? ""),
  }
}
