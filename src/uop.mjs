import { randomUUID } from "node:crypto"
import { uopSign } from "./signer.mjs"
import { wsgDecrypt, wsgEncrypt } from "./wsg.mjs"
import { httpFetch, withTimeout } from "./harness.mjs"

const ACCESS_URL = "https://access-open.quark.cn/wsg_access"
const CLIENT_ID = "533"
const CLIENT_VERSION = "7.6.0.1089"
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36"

export function newUtdId() {
  return `axT79${randomUUID().replace(/-/g, "").slice(0, 19)}`
}

export function clientInfo(utdid) {
  const fields = [
    ["app_name", "ucpro"],
    ["bssid", ""],
    ["client_identity", CLIENT_ID],
    ["idfa", ""],
    ["imei", ""],
    ["imsi", ""],
    ["ip", ""],
    ["mac", ""],
    ["machine", ""],
    ["net_id", ""],
    ["net_type", ""],
    ["os", "Windows"],
    ["port", ""],
    ["sn", ""],
    ["ssid", ""],
    ["udid", ""],
    ["utdid", utdid],
    ["version", CLIENT_VERSION],
  ]
  return fields.map(([key, value]) => `${key}:${value}`).join("`")
}

export function uopQuery(params) {
  return Object.keys(params).map((key) => `${key}=${encodeURIComponent(params[key])}`).join("&")
}

export async function uopAccessRequest({ method, utdid, params = {}, fetcher }) {
  const base = {
    client_id: CLIENT_ID,
    client_info: clientInfo(utdid),
    method,
    request_id: randomUUID(),
    v: "1.2",
    ...params,
  }
  const signed = { ...base, sign: uopSign(base) }
  // 契约铁律 3：走本实例注入 fetch（BUG #71/#82）；20s 超时兜底（BUG #72）。
  const controller = new AbortController()
  const response = await withTimeout(
    (typeof fetcher === "function" ? fetcher : httpFetch)(ACCESS_URL, {
      method: "POST",
      headers: { "content-type": "text/plain", "user-agent": USER_AGENT },
      body: wsgEncrypt(uopQuery(signed)),
      signal: controller.signal,
    }),
    20_000,
    "WSG 通道请求超时（20000ms）",
    504,
    controller,
  )
  // BUG #93：body 读取纳入同一超时，headers 后 stall 不再挂死。
  const text = await withTimeout(response.text(), 20_000, "WSG 通道响应读取超时（20000ms）", 504, controller)
  if (!text.startsWith("Nx")) throw new Error(text.slice(0, 200) || `WSG 通道返回 HTTP ${response.status}`)
  try { return JSON.parse(wsgDecrypt(text.trim())) } catch { throw new Error("WSG 响应无法解析") }
}

export async function basicInfoByTicket({ ticket, utdid, fetcher }) {
  let current = ticket
  let message = ""
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const payload = await uopAccessRequest({ method: "cas.getUserBasicInfoByServiceTicket", utdid, params: { service_ticket: current }, fetcher })
    message = payload?.message ?? ""
    const data = payload?.data
    if (data && typeof data === "object") {
      const renewed = [data.service_ticket, data.st, data.ticket, data.new_service_ticket]
        .map((value) => String(value ?? ""))
        .find((value) => value.startsWith("sta") && value !== current)
      const uid = String(data.uid ?? data.uid_string ?? "")
      if (uid) {
        return { uid, nickname: data.nickname ?? "", avatar: data.avatar_uri ?? "", serviceTicket: renewed || current }
      }
      if (renewed) { current = renewed; continue }
    }
    if (typeof data === "string" && data.startsWith("sta") && data !== current) { current = data; continue }
    break
  }
  throw new Error(message || "票据未返回账号信息")
}
