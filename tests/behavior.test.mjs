import assert from "node:assert/strict"
import test from "node:test"
import { KbotPlugin } from "../index.mjs"
import { consumeChatStream } from "../src/harness.mjs"
import { errorResponse, jsonCompletion } from "../src/protocol.mjs"

const CREDENTIAL = {
  nickname: "tester",
  userId: "100",
  utdId: "utd-abc",
  kpsWg: "kps",
  signWg: "sign",
  vcode: "123",
}
const AUTH = { key: JSON.stringify(CREDENTIAL) }

const MODELS_JSON = JSON.stringify({
  success: true,
  data: {
    models: [
      { model: "qwen3.8-flash", name: "Qwen", show: true, multimodal: false, contextWindow: 1000, maxTokens: 100 },
    ],
  },
})

function sseBody(frames) {
  return frames.map((frame) => `data:${JSON.stringify(frame)}\n\n`).join("") + "data:[DONE]\n\n"
}

const CHAT_FRAMES = [
  { choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
  { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "get_weather", arguments: "" } }] }, finish_reason: null }] },
  { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":"北京"}' } }] }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } },
]

/** 用假上游驱动真实 loader：模型目录返回 JSON，对话返回 SSE。 */
function withFakeUpstream(fn) {
  const original = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/harness/models")) {
      return new Response(MODELS_JSON, { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url.includes("/harness/chat/completions")) {
      return new Response(sseBody(CHAT_FRAMES), { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    if (url.includes("/1/right/credit/usage")) {
      return new Response(JSON.stringify({ code: 0, data: { current_credits: 100, monthly_credits: 200 } }), { status: 200 })
    }
    return new Response("{}", { status: 404 })
  }
  return Promise.resolve(fn()).finally(() => { globalThis.fetch = original })
}

const request = (body) => new Request("http://localhost/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
})

test("能力声明：toolcall=true，output 五类布尔写全，free 明确", async () => {
  const plugin = await KbotPlugin()
  const rows = Object.values(plugin.provider.models ? await plugin.provider.models(null, {}) : {})
  assert.ok(rows.length > 0)
  const row = rows[0]
  assert.equal(row.capabilities.toolcall, true, "上游实测支持 tools，声明 false 会静默关掉工具")
  for (const key of ["text", "image", "audio", "video", "pdf"]) {
    assert.equal(typeof row.capabilities.output[key], "boolean", `output.${key} 必须显式布尔`)
    assert.equal(typeof row.capabilities.input[key], "boolean", `input.${key} 必须显式布尔`)
  }
  assert.equal(row.free, false)
})

test("consumeChatStream 组装 tool_calls 并透传 finish_reason", async () => {
  const response = new Response(sseBody(CHAT_FRAMES), { status: 200, headers: { "content-type": "text/event-stream" } })
  const frames = []
  const result = await consumeChatStream(response, { onFrame: (delta) => frames.push(delta) })
  assert.equal(result.finishReason, "tool_calls")
  assert.equal(result.toolCalls.length, 1)
  assert.equal(result.toolCalls[0].id, "call_1")
  assert.equal(result.toolCalls[0].function.name, "get_weather")
  assert.equal(result.toolCalls[0].function.arguments, '{"city":"北京"}')
  assert.equal(result.usage.prompt_tokens, 5)
  assert.ok(frames.some((delta) => Array.isArray(delta.tool_calls)), "onFrame 必须收到工具帧")
})

test("流式：显式 stream=true 输出 SSE 且含 tool_calls 帧", async () => {
  await withFakeUpstream(async () => {
    const plugin = await KbotPlugin()
    const loader = await plugin.auth.loader(async () => AUTH)
    const response = await loader.fetch(request({ model: "qwen3.8-flash", messages: [{ role: "user", content: "天气" }], stream: true }))
    assert.equal(response.status, 200)
    assert.match(response.headers.get("content-type"), /event-stream/)
    const text = await response.text()
    assert.match(text, /tool_calls/)
    assert.match(text, /"finish_reason":"tool_calls"/)
    assert.match(text, /"usage"/)
  })
})

test("未声明 stream 时按 OpenAI 语义走非流式 JSON", async () => {
  await withFakeUpstream(async () => {
    const plugin = await KbotPlugin()
    const loader = await plugin.auth.loader(async () => AUTH)
    const response = await loader.fetch(request({ model: "qwen3.8-flash", messages: [{ role: "user", content: "天气" }] }))
    assert.equal(response.status, 200)
    assert.match(response.headers.get("content-type"), /application\/json/, "缺省 stream 必须是 JSON，不能悄悄转成 SSE")
    const body = await response.json()
    assert.equal(body.choices[0].finish_reason, "tool_calls")
    assert.equal(body.choices[0].message.tool_calls[0].function.name, "get_weather")
    assert.equal(body.usage.prompt_tokens, 5)
  })
})

test("未登录时 loader 给真实 401 并标 signIn=expired", async () => {
  const plugin = await KbotPlugin()
  const loader = await plugin.auth.loader(async () => null)
  const response = await loader.fetch(request({ model: "m", messages: [] }))
  assert.equal(response.status, 401)
  assert.equal(response.headers.get("x-magpie-sign-in"), "expired")
})

test("errorResponse 透出 signIn 与 Retry-After", () => {
  const kept = errorResponse("额度读取失败", 503, { signIn: "kept" })
  assert.equal(kept.headers.get("x-magpie-sign-in"), "kept")
  const limited = errorResponse("余额不足", 429)
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get("retry-after"), "5")
})

test("jsonCompletion 带 tool_calls 时 finish_reason 为 tool_calls", () => {
  const body = jsonCompletion("id", "m", "", { prompt_tokens: 1 }, [{ id: "c", type: "function", function: { name: "f", arguments: "{}" } }])
  assert.equal(body.choices[0].finish_reason, "tool_calls")
  assert.equal(body.choices[0].message.content, null)
})
