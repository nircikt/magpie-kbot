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

export function jsonCompletion(id, model, text) {
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }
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
