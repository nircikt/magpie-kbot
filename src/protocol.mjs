import { randomUUID } from "node:crypto"

export function sseHeaders() {
  return {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  }
}

/**
 * 统一 chunk 编码。delta 原样透传，因此 tool_calls / reasoning 帧不会被丢弃。
 */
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

/**
 * BUG #113：上游真实 finish_reason 优先于 tool_calls 推断。
 * 原先「有 tool_calls 就无条件写 tool_calls」会把 length/content_filter 截断当成完整工具调用，
 * agent 拿半截 arguments 去执行（与 #97 同一类改写，只是发生在工具分支）。
 * 上游说 stop 或没说时，有工具调用才推断为 tool_calls；流式与非流式共用这一条规则。
 */
export function resolveFinishReason(finishReason, hasToolCalls) {
  const reason = typeof finishReason === "string" && finishReason && finishReason !== "null" ? finishReason : ""
  if (reason && reason !== "stop") return reason
  return hasToolCalls ? "tool_calls" : (reason || "stop")
}

export function jsonCompletion(id, model, text, usage, toolCalls, reasoning, finishReason) {
  const message = { role: "assistant", content: text || (toolCalls?.length ? null : "") }
  if (toolCalls?.length) message.tool_calls = toolCalls
  // 上游 enable_thinking=true 时非流式也要把思维链带回去，否则宿主看到的是空推理。
  if (reasoning) message.reasoning_content = reasoning
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    // BUG #97：上游 finish_reason（length/content_filter 等）必须透传，改写成 stop
    // 会让宿主把截断输出当完整回答（流式路径早已透传，非流式此前丢失）。
    choices: [{ index: 0, message, finish_reason: resolveFinishReason(finishReason, Boolean(toolCalls?.length)) }],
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

/**
 * 错误响应统一出口。
 * - status：真实 HTTP 状态码（绝不用 200 承载错误）
 * - signIn："expired" 表示账号需重登；"kept" 表示保留账号（额度读不到/上游抖动）
 * - retryAfter：429 必带，避免网关指数重试放大成挂死
 */
export function errorResponse(message, status = 502, { signIn, retryAfter, type = "provider_error" } = {}) {
  const headers = { "content-type": "application/json; charset=utf-8" }
  if (signIn) headers["x-magpie-sign-in"] = signIn
  if (retryAfter != null) headers["retry-after"] = String(retryAfter)
  else if (status === 429) headers["retry-after"] = "5"
  return new Response(JSON.stringify({ error: { message: String(message), type } }), {
    status,
    headers,
  })
}
