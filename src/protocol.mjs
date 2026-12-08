import { randomUUID } from "node:crypto"

export function sseHeaders() {
  return {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  }
}

export function encodeChunk(id, model, { delta = {}, finishReason = null } = {}) {
  const payload = {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
  return `data: ${JSON.stringify(payload)}\n\n`
}

export function encodeDone() {
  return "data: [DONE]\n\n"
}

export function jsonCompletion(id, model, text, usage) {
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    // 上游 SSE 最后一帧带真实 usage；缺失时才回退 0，不再无条件写死。
    usage: normalizeUsage(usage),
  }
}

export function normalizeUsage(usage) {
  const u = usage && typeof usage === "object" ? usage : {}
  const pt = Number(u.prompt_tokens) || 0
  const ct = Number(u.completion_tokens) || 0
  const tt = Number(u.total_tokens) || pt + ct
  return {
    prompt_tokens: pt,
    completion_tokens: ct,
    total_tokens: tt,
    ...(u.prompt_tokens_details ? { prompt_tokens_details: u.prompt_tokens_details } : {}),
    ...(u.completion_tokens_details ? { completion_tokens_details: u.completion_tokens_details } : {}),
  }
}

export function encodeUsageChunk(id, model, usage) {
  const payload = {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [],
    usage: normalizeUsage(usage),
  }
  return `data: ${JSON.stringify(payload)}\n\n`
}

export function newCompletionId() {
  return `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`
}

export function errorResponse(message, status = 502) {
  return new Response(JSON.stringify({ error: { message: String(message), type: "provider_error" } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}
