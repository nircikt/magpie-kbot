import { createHmac } from "node:crypto"

export const KBOT_SECRET = "64b6dab569294b3e99ad04e140b66302"
export const SECURE_NO_HEX = "3714"
export const UOP_SALT = "cti30uk26JyjgDQI"
export const HARNESS_CHAT_PATH = "/harness/chat/completions"
export const HARNESS_MODELS_PATH = "/harness/models"

export function uopSignatureText(params) {
  return Object.keys(params).sort().map((key) => `${key}=${params[key]}`).join("") + UOP_SALT
}

export function uopSign(params) {
  const digest = createHmac("sha1", KBOT_SECRET).update(uopSignatureText(params), "utf8").digest("hex")
  return `${SECURE_NO_HEX}${digest}`
}

export function signatureText({ method, path, ut, bizId, reqId, bodyText }) {
  return `${String(method).toUpperCase()}:${path}:${ut}:${bizId}:${reqId}:${bodyText ?? ""}`
}

export function signText(text, timestamp) {
  const digest = createHmac("sha1", KBOT_SECRET).update(`${text}${timestamp}`, "utf8").digest("hex")
  return `${SECURE_NO_HEX}${digest}`
}

export function signRequest({ method, path, ut, bizId, reqId, bodyText, timestamp = Date.now() }) {
  const text = signatureText({ method, path, ut, bizId, reqId, bodyText })
  return { sign: signText(text, timestamp), timestamp: String(timestamp), text }
}
