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
      // 真实链路：解密后是 {code, data} 信封，readUsage 取 data；data 本身是扁平字段（实测）。
      return new Response(JSON.stringify({
        code: 0,
        data: {
          member_type: "NORMAL", member_name: "免费用户",
          current_credits: "100", gifted_credits: "100", paid_credits: "0", monthly_credits: "200",
          next_grant_at: 1798848000000, stat_at: 1796914726418,
        },
      }), { status: 200 })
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

test("提前读到 [DONE] 会 cancel 底层 body，不漏连接", async () => {
  let cancelled = false
  let pushes = 0
  const body = new ReadableStream({
    pull(controller) {
      if (pushes++ === 0) {
        controller.enqueue(new TextEncoder().encode('data:{"choices":[{"delta":{"content":"hi"}}]}\n\n'))
        return
      }
      controller.enqueue(new TextEncoder().encode("data:[DONE]\n\n"))
    },
    cancel() { cancelled = true },
  })
  const result = await consumeChatStream(new Response(body, { status: 200 }), {})
  assert.equal(result.text, "hi")
  assert.equal(cancelled, true, "提前结束后必须 cancel，否则连接不还池")
})

test("总时长超时截断慢速滴流（空闲看门狗抓不到）", async () => {
  const body = new ReadableStream({
    pull(controller) {
      controller.enqueue(new TextEncoder().encode('data:{"choices":[{"delta":{"content":"x"}}]}\n\n'))
    },
  })
  await assert.rejects(
    () => consumeChatStream(new Response(body, { status: 200 }), { idleMs: 10_000, totalMs: 120 }),
    (error) => error.status === 504 && /总时长超时/.test(error.message),
  )
})

test("客户端 cancel 后不再 enqueue 也不抛未捕获异常", async () => {
  await withFakeUpstream(async () => {
    const plugin = await KbotPlugin()
    const loader = await plugin.auth.loader(async () => AUTH)
    const response = await loader.fetch(request({ model: "qwen3.8-flash", messages: [{ role: "user", content: "hi" }], stream: true }))
    const reader = response.body.getReader()
    await reader.read()
    await reader.cancel()
    await new Promise((resolve) => setTimeout(resolve, 120))
  })
})

test("活动判定认数字时间戳（毫秒与秒）", async () => {
  const { todayClaimEvidence } = await import("../src/activity.mjs")
  const now = Date.parse("2026-12-10T04:00:00Z")
  for (const stamp of [now, Math.floor(now / 1000)]) {
    const evidence = todayClaimEvidence({ consumptions: [{ occurredTime: stamp, title: "每日签到", pointDelta: 5 }] }, now)
    assert.equal(evidence?.credit, 5, `时间戳 ${stamp} 未被识别`)
  }
})

test("余额不足在任何响应形态都标 insufficient，阻止宿主指数重试", async () => {
  const { parseErrorPayload } = await import("../src/harness.mjs")
  const shapes = [
    { msg: "余额不足", success: false },
    { errorCode: 402, errorMsg: "积分不足，请充值" },
    { error: { message: "quota exceeded" } },
  ]
  for (const shape of shapes) {
    const err = parseErrorPayload(JSON.stringify(shape))
    assert.equal(err?.insufficient, true, `${JSON.stringify(shape)} 未标 insufficient`)
  }
  // 鉴权失败不能被误标成余额不足
  const authErr = parseErrorPayload(JSON.stringify({ errorCode: 401, errorMsg: "签名验证失败" }))
  assert.equal(authErr.signIn, "expired")
  assert.equal(authErr.insufficient, undefined)
})

test("额度窗口：三窗口原样上报 used/limit/resetsAt，不重算不填 0", async () => {
  const original = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/1/right/credit/usage")) {
      return new Response(JSON.stringify({ code: 0, data: {
        member_type: "NORMAL", member_name: "免费用户",
        current_credits: "1822.41", monthly_credits: "2000", next_grant_at: 1798848000000,
        five_hours: { limit: "540", remaining: "437.57", used: "102.43", remaining_percentage: "81.03", reset_at: 1796928555480, available: true },
        week: { limit: "1200", remaining: "1022.41", used: "177.59", remaining_percentage: "85.20", reset_at: 1797219143925, available: true },
        month: { limit: "2000", remaining: "1822.41", used: "177.59", remaining_percentage: "91.12", reset_at: 1798848000000, available: true },
      } }), { status: 200 })
    }
    return new Response("{}", { status: 404 })
  }
  try {
    const plugin = await KbotPlugin()
    const result = await plugin.auth.usage(async () => AUTH)
    assert.equal(result.windows.length, 3, "5 小时/7 天/月三个窗口都要上报")
    const five = result.windows.find((w) => w.name.includes("5 小时"))
    // 厂商报的 used=102.43 / limit=540 → 18.97%；反算 100-81.03=18.97 恰好一致，这里验证用的是原始 used
    assert.equal(five.amount, 102.43)
    assert.equal(five.limit, 540)
    assert.equal(five.used, 18.97)
    assert.equal(five.resetsAt, 1796928555480, "重置时间必须透传，宿主才能显示倒计时")
    const month = result.windows.find((w) => w.name.includes("月"))
    assert.equal(month.resetsAt, 1798848000000)
  } finally {
    globalThis.fetch = original
  }
})

test("额度窗口缺 used 时省略字段，绝不填 0（0=已用尽会被路由当空账号）", async () => {
  const original = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/1/right/credit/usage")) {
      return new Response(JSON.stringify({ code: 0, data: {
        five_hours: { limit: "540", remaining: "500", reset_at: 1796928555480, available: true },
      } }), { status: 200 })
    }
    return new Response("{}", { status: 404 })
  }
  try {
    const plugin = await KbotPlugin()
    const result = await plugin.auth.usage(async () => AUTH)
    const five = result.windows[0]
    assert.equal(five.used, undefined, "厂商没报 used 必须省略，不能填 0")
    assert.equal(five.resetsAt, 1796928555480)
    assert.match(five.display, /剩余/)
  } finally {
    globalThis.fetch = original
  }
})

test("checkin 走契约字段 outcome（写 status 会被宿主改写成 failed）", async () => {
  await withFakeUpstream(async () => {
    const plugin = await KbotPlugin()
    // 无流水实证 → 必须是 captcha，且不能出现自定义 status 字段
    const manual = await plugin.auth.checkin(async () => AUTH)
    assert.equal(manual.outcome, "captcha", "无签到端点时如实报 captcha")
    assert.equal(manual.status, undefined, "契约里没有 status 字段")
    assert.ok(["claimed", "done", "ineligible", "inactive", "captcha", "failed"].includes(manual.outcome))
    assert.equal(typeof manual.until, "number")
    // until 必须是北京时间次日 00:00（签到日切，即 UTC 16:00），不是月度发放 1798848000000（2027-01-02）
    assert.equal(manual.until % 86_400_000, 16 * 3600_000, "until 应是北京日切 UTC16:00")
    assert.notEqual(manual.until, 1798848000000, "月度发放时间不能当签到 until")
    // 未登录
    const anonymous = await plugin.auth.checkin(async () => null)
    assert.equal(anonymous.outcome, "inactive")
  })
})

test("模型目录拉取失败时打 magpie.fellBack 标记，宿主才会重试", async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response("boom", { status: 500 })
  try {
    const plugin = await KbotPlugin()
    const map = await plugin.provider.models(null, { auth: AUTH })
    assert.equal(map[Symbol.for("magpie.fellBack")], true, "兜底目录必须带 fellBack 标记")
    assert.ok(Object.keys(map).length > 0, "兜底也必须给静态模型，不能 0 models")
    // 无凭据同样走兜底
    const anonymous = await plugin.provider.models(null, {})
    assert.equal(anonymous[Symbol.for("magpie.fellBack")], true)
  } finally {
    globalThis.fetch = original
  }
})

test("推理链路：enable_thinking 透传、reasoning_content 不被当成正文", async () => {
  const frames = [
    { choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { reasoning_content: "先算平方" }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: "9" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 12, total_tokens: 15 } },
  ]
  const original = globalThis.fetch
  let seenBody = null
  globalThis.fetch = async (input, init) => {
    const url = String(input?.url ?? input)
    if (url.includes("/harness/models")) return new Response(MODELS_JSON, { status: 200, headers: { "content-type": "application/json" } })
    if (url.includes("/harness/chat/completions")) {
      seenBody = JSON.parse(String(init?.body ?? "{}"))
      return new Response(sseBody(frames), { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    return new Response("{}", { status: 404 })
  }
  try {
    const plugin = await KbotPlugin()
    const loader = await plugin.auth.loader(async () => AUTH)
    const response = await loader.fetch(request({ model: "qwen3.8-flash", messages: [{ role: "user", content: "3 的平方" }] }))
    const body = await response.json()
    assert.equal(body.choices[0].message.content, "9", "思维链不能混进正文")
    assert.equal(body.choices[0].message.reasoning_content, "先算平方", "非流式必须带回推理")
    const streaming = await loader.fetch(request({ model: "qwen3.8-flash", messages: [{ role: "user", content: "3 的平方" }], stream: true }))
    const text = await streaming.text()
    assert.match(text, /reasoning_content/, "流式必须原样透传推理帧")
  } finally {
    globalThis.fetch = original
  }
  assert.ok(seenBody, "上游请求体必须被构造")
})

test("上游不支持视觉：多模态模型也要声明 image=false，避免静默吞图", async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({
    success: true,
    data: { models: [{ model: "qwen3.8-flash", name: "默认", multimodal: true, deepThinking: true, reasoningEffortList: [{ value: "max", isDefault: true }] }] },
  }), { status: 200, headers: { "content-type": "application/json" } })
  try {
    const plugin = await KbotPlugin()
    const map = await plugin.provider.models(null, { auth: AUTH })
    const row = map["qwen3.8-flash"]
    assert.equal(row.capabilities.input.image, false, "上游实测拒绝 content 数组，声明 true 等于骗宿主")
    assert.deepEqual(row.modalities.input, ["text"])
    assert.equal(row.capabilities.reasoning, true, "deepThinking 模型应声明推理能力")
  } finally {
    globalThis.fetch = original
  }
})
