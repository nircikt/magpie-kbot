import assert from "node:assert/strict"
import test from "node:test"
import vm from "node:vm"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { KbotPlugin } from "../index.mjs"
import { consumeChatStream, configureFetch } from "../src/harness.mjs"
import { errorResponse, jsonCompletion } from "../src/protocol.mjs"
import { uopAccessRequest } from "../src/uop.mjs"
import { startLoginPage } from "../src/login-page.mjs"
import { wsgEncrypt } from "../src/wsg.mjs"
import { readAccount } from "../src/account.mjs"

const CREDENTIAL = {
  nickname: "tester",
  userId: "100",
  utdId: "utd-abc",
  kpsWg: "kps",
  signWg: "sign",
  vcode: "123",
}
const AUTH = { key: JSON.stringify(CREDENTIAL) }
// 模型目录缓存跨实例共享，需要独立目录的用例用唯一账号，避免命中别的用例缓存。
const freshAuth = () => ({ key: JSON.stringify({ ...CREDENTIAL, utdId: `t-${Math.random().toString(36).slice(2)}` }) })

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
    if (url.includes("/1/right/bill")) {
      return new Response(JSON.stringify({ data: { data: { todayGifted: 0, todayConsumed: 0, balance: 100 } } }), { status: 200 })
    }
    if (url.includes("/activity/ai-member/gift/claim")) {
      return new Response(wsgEncrypt(JSON.stringify({ code: 2000000, data: { status: "CLAIMED", days: 7 } })), { status: 200 })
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

test("非流式 chat 透传 signal：宿主取消后中止消费并释放连接", async () => {
  // 模拟上游永不结束的流：只有收到 signal 中止才可能提前返回。
  let cancelled = false
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'))
    },
    cancel() { cancelled = true },
  })
  const abort = new AbortController()
  const task = consumeChatStream(new Response(stream, { status: 200 }), { signal: abort.signal, idleMs: 60_000 })
  setTimeout(() => abort.abort(), 40)
  const result = await task
  assert.equal(cancelled, true, "中止后必须 cancel 底层流，否则连接泄漏")
  assert.equal(result.text, "a", "中止前已收到的正文应保留")
})

test("空闲看门狗超时必须抛 504，不能 cancel 抢先转成空成功（BUG #52）", async () => {
  // 上游只发头、正文永不来：idle 超时必须 reject，而不是 resolve 空文本。
  const stream = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n')) },
  })
  await assert.rejects(
    () => consumeChatStream(new Response(stream, { status: 200 }), { idleMs: 80 }),
    (err) => err.status === 504 && /空闲超时/.test(err.message),
  )
})

test("keepalive 注释行不续期空闲看门狗（BUG #53）", async () => {
  let stop = false
  const stream = new ReadableStream({
    start(c) {
      const tick = () => { if (stop) return; c.enqueue(new TextEncoder().encode(": keepalive\n\n")); setTimeout(tick, 20) }
      tick()
    },
    cancel() { stop = true },
  })
  const t0 = Date.now()
  await assert.rejects(
    () => consumeChatStream(new Response(stream, { status: 200 }), { idleMs: 80 }),
    (err) => err.status === 504,
  )
  stop = true
  assert.ok(Date.now() - t0 < 1000, "keepalive 不能把看门狗无限续期")
})

test("模型行顶层带 toolcall 与 tool_call（契约 §P4.2，BUG #54）", async () => {
  const plugin = await KbotPlugin()
  const map = await plugin.provider.models({}, { auth: null })
  const row = Object.values(map)[0]
  assert.equal(row.toolcall, true, "动态行顶层 toolcall")
  assert.equal(row.tool_call, true, "静态行顶层 tool_call")
  assert.equal(row.capabilities.toolcall, true)
})

test("上游空目录视为失败：打 fellBack 标记 + 短 TTL（BUG #55）", async () => {
  const FELL = Symbol.for("magpie.fellBack")
  const orig = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/harness/models")) return new Response(JSON.stringify({ success: true, data: { models: [] } }), { status: 200 })
    return new Response("{}", { status: 404 })
  }
  try {
    const plugin = await KbotPlugin()
    const auth = { key: JSON.stringify({ utdId: "audit-empty", userId: "u-empty", nickname: "n" }) }
    const map = await plugin.provider.models({}, { auth })
    assert.equal(map[FELL], true, "空目录兜底必须打 fellBack，宿主才会继续重试")
  } finally { globalThis.fetch = orig }
})

test("额度字段为 null/空串时省略 used/resetsAt，不填 0（BUG #56）", async () => {
  const orig = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/1/right/credit/usage")) {
      return new Response(JSON.stringify({ code: 0, data: {
        five_hours: { limit: "540", remaining: null, used: null, reset_at: null, available: true },
        week: { limit: "1200", remaining: "", used: "", reset_at: "", available: true },
      } }), { status: 200 })
    }
    return new Response("{}", { status: 404 })
  }
  try {
    const plugin = await KbotPlugin()
    const result = await plugin.auth.usage(async () => AUTH)
    // remaining/used 全 null/空 → 两个窗口都无有效数据，应被跳过而非产出 used:0/resetsAt:0
    for (const w of result.windows) {
      assert.notEqual(w.used, 0, "null/空串不能变成 used:0")
      assert.notEqual(w.resetsAt, 0, "null/空串不能变成 resetsAt:0（1970 倒计时）")
    }
  } finally { globalThis.fetch = orig }
})

test("usage 接收 signal：宿主取消后立即结束，不等 20s 额度超时（BUG #60）", async () => {
  const orig = globalThis.fetch
  // 额度接口永不应答，只有 signal 能让它结束。
  globalThis.fetch = async (input, init) => new Promise((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))
  })
  try {
    const plugin = await KbotPlugin()
    const abort = new AbortController()
    const t0 = Date.now()
    const task = plugin.auth.usage(async () => AUTH, {}, { signal: abort.signal })
    setTimeout(() => abort.abort(), 40)
    // 取消时 usage 会把取消错误抛回宿主（不是静默返回空窗口）。
    await task.catch(() => {})
    assert.ok(Date.now() - t0 < 3000, "signal 必须真正中止额度请求，不能等 20s 超时")
  } finally { globalThis.fetch = orig }
})

test("usage 成功缓存 60s：连续两次读只打一次上游（BUG #61）", async () => {
  const orig = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/1/right/credit/usage")) {
      calls += 1
      return new Response(JSON.stringify({ code: 0, data: { five_hours: { limit: "540", used: "100", remaining: "440", reset_at: "1796928555480", available: true } } }), { status: 200 })
    }
    return new Response("{}", { status: 404 })
  }
  try {
    const plugin = await KbotPlugin()
    const auth = freshAuth()
    await plugin.auth.usage(async () => auth)
    await plugin.auth.usage(async () => auth)
    assert.equal(calls, 1, "成功额度必须缓存 60s，第二次不应打上游")
  } finally { globalThis.fetch = orig }
})

test("本机导入 authorize 秒回，不做额度网络请求（BUG #62）", async () => {
  const orig = globalThis.fetch
  let usageCalls = 0
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/1/right/credit/usage")) { usageCalls += 1; return new Response("{}", { status: 200 }) }
    return new Response("{}", { status: 404 })
  }
  try {
    const plugin = await KbotPlugin()
    const method = plugin.auth.methods.find((m) => m.label?.includes("本机") || m.label?.includes("导入"))
    if (!method) return // 该方法不存在则跳过
    const t0 = Date.now()
    await method.authorize({})
    assert.ok(Date.now() - t0 < 200, "authorize 必须秒回，不能等额度接口")
    assert.equal(usageCalls, 0, "authorize 不应打额度接口")
  } finally { globalThis.fetch = orig }
})

test("签到流水 UTC 时间戳按北京日切判定，不漏判（BUG #62）", async () => {
  const { evaluateActivity } = await import("../src/activity.mjs")
  // 北京 2026-12-11 01:00 = UTC 2026-12-10 17:00
  const beijingNow = new Date("2026-12-11T01:00:00+08:00").getTime()
  const data = {
    transactions: [
      { occurred_at: "2026-12-10T17:30:00Z", title: "每日签到", pointDelta: 5 },
    ],
  }
  const result = evaluateActivity(data, beijingNow)
  assert.equal(result?.credit, 5, "UTC 时间戳属于北京当日必须被认出")
})

test("模型目录跨实例共享缓存，两实例只拉一次（BUG #63）", async () => {
  const orig = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/harness/models")) {
      calls += 1
      return new Response(JSON.stringify({ success: true, data: { models: [{ model: "m1", name: "M1" }] } }), { status: 200 })
    }
    return new Response("{}", { status: 404 })
  }
  try {
    const auth = { key: JSON.stringify({ utdId: `shared-${Date.now()}`, userId: "u", nickname: "n" }) }
    const p1 = await KbotPlugin()
    const p2 = await KbotPlugin()
    await p1.provider.models({}, { auth })
    await p2.provider.models({}, { auth })
    assert.equal(calls, 1, "两个插件实例必须共享模型目录缓存")
  } finally { globalThis.fetch = orig }
})

test("宿主注入的 options.fetch 被优先使用（BUG #64）", async () => {
  let calls = 0
  const injected = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/harness/models")) {
      calls += 1
      return new Response(JSON.stringify({ success: true, data: { models: [{ model: "im1", name: "IM1" }] } }), { status: 200 })
    }
    return new Response("{}", { status: 404 })
  }
  const plugin = await KbotPlugin({}, { fetch: injected })
  const auth = { key: JSON.stringify({ utdId: `inject-${Date.now()}`, userId: "u2", nickname: "n2" }) }
  await plugin.provider.models({}, { auth })
  assert.ok(calls >= 1, "必须走宿主注入的 fetch，而不是全局 fetch")
  await KbotPlugin() // 恢复全局 fetch，避免污染后续测试
})

test("BUG-90: SSE 末帧无结尾换行时 EOF 冲刷残留 buffer，不丢 finish/usage/正文", async () => {
  const enc = new TextEncoder()
  const body = 'data:{"choices":[{"index":0,"delta":{"content":"你好"},"finish_reason":null}]}\n\n'
    + 'data:{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}'
  const res = new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(body)); c.close() } }), { status: 200, headers: { "content-type": "text/event-stream" } })
  const r = await consumeChatStream(res, {})
  assert.equal(r.text, "你好")
  assert.equal(r.finishReason, "stop")
  assert.equal(r.usage?.total_tokens, 7)
  // [DONE] 之后的残留不再消费（正常终止语义不变）
  const res2 = new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode('data:{"choices":[{"index":0,"delta":{"content":"a"},"finish_reason":"stop"}]}\n\ndata:[DONE]\n\ntrailing')); c.close() } }), { status: 200, headers: { "content-type": "text/event-stream" } })
  const r2 = await consumeChatStream(res2, {})
  assert.equal(r2.text, "a")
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

test("BUG-91: getAuth 抛错时 loader 给 401、usage 给契约对象，不向宿主抛异常", async () => {
  const plugin = await KbotPlugin()
  const boom = async () => { throw new Error("account store unavailable") }
  const usage = await plugin.auth.usage(boom)
  assert.equal(usage.signIn, "kept")
  assert.ok(Array.isArray(usage.windows))
  assert.match(usage.error, /账号读取失败/)
  const loader = await plugin.auth.loader(boom)
  const res = await loader.fetch(request({ model: "m", messages: [{ role: "user", content: "hi" }] }))
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  const checkin = await plugin.auth.checkin(boom)
  assert.equal(checkin.outcome, "inactive")
})

test("BUG-89: 额度缓存进程级共享——双实例并发 usage 只打一次上游", async () => {
  let calls = 0
  const countingFetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/1/right/credit/usage")) {
      calls += 1
      return new Response(JSON.stringify({ code: 0, data: { member_type: "NORMAL", current_credits: "100", monthly_credits: "200" } }), { status: 200 })
    }
    return new Response("{}", { status: 200 })
  }
  const auth = { key: JSON.stringify({ ...CREDENTIAL, utdId: `dup-${Math.random().toString(36).slice(2)}` }) }
  const getAuth = async () => auth
  const a = await KbotPlugin(undefined, { fetch: countingFetch })
  const b = await KbotPlugin(undefined, { fetch: countingFetch })
  await Promise.all([a.auth.usage(getAuth), b.auth.usage(getAuth)])
  assert.equal(calls, 1, "cross-instance concurrent usage must merge into one upstream read")
  calls = 0
  await Promise.all([a.auth.usage(getAuth), b.auth.usage(getAuth)])
  assert.equal(calls, 0, "within 60s success TTL no instance may re-hit upstream")
})

test("BUG-87: 未知模型 404 model_not_found，不静默替换成目录第一个模型", async () => {
  await withFakeUpstream(async () => {
    const plugin = await KbotPlugin()
    const loader = await plugin.auth.loader(async () => freshAuth())
    const response = await loader.fetch(request({ model: "no-such-model", messages: [{ role: "user", content: "hi" }] }))
    assert.equal(response.status, 404)
    const body = await response.json()
    assert.equal(body.error.type, "model_not_found")
    assert.match(body.error.message, /no-such-model/)
    const missing = await loader.fetch(request({ messages: [{ role: "user", content: "hi" }] }))
    assert.equal(missing.status, 400)
  })
})

test("BUG-88: content 数组含非文本部分时 400 明示，不静默丢图作答", async () => {
  await withFakeUpstream(async () => {
    const plugin = await KbotPlugin()
    const loader = await plugin.auth.loader(async () => freshAuth())
    const response = await loader.fetch(request({
      model: "qwen3.8-flash",
      messages: [{ role: "user", content: [{ type: "text", text: "看图" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }],
    }))
    assert.equal(response.status, 400)
    assert.match((await response.json()).error.message, /仅支持文本/)
    // 纯文本数组仍合法放行
    const ok = await loader.fetch(request({ model: "qwen3.8-flash", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }))
    assert.equal(ok.status, 200)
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
    const result = await plugin.auth.usage(async () => freshAuth())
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
    const result = await plugin.auth.usage(async () => freshAuth())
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
    // 无流水实证且本渠道无签到活动 → inactive（BUG #77：captcha 专指厂商要人机验证）
    const manual = await plugin.auth.checkin(async () => AUTH)
    assert.equal(manual.outcome, "inactive", "无签到活动时如实报 inactive，不误报 captcha")
    assert.equal(manual.status, undefined, "契约里没有 status 字段")
    assert.ok(["claimed", "done", "ineligible", "inactive", "captcha", "failed"].includes(manual.outcome))
    assert.equal(manual.until, undefined, "inactive 不带冷却，宿主当天稍后重试")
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
    const map = await plugin.provider.models(null, { auth: freshAuth() })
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
    const map = await plugin.provider.models(null, { auth: freshAuth() })
    const row = map["qwen3.8-flash"]
    assert.equal(row.capabilities.input.image, false, "上游实测拒绝 content 数组，声明 true 等于骗宿主")
    assert.deepEqual(row.modalities.input, ["text"])
    assert.equal(row.capabilities.reasoning, true, "deepThinking 模型应声明推理能力")
  } finally {
    globalThis.fetch = original
  }
})

test("同设备不同账号不串额度缓存：键含 userId（BUG #65）", async () => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/1/right/credit/usage")) {
      calls += 1
      const used = calls === 1 ? "100" : "200"
      return new Response(JSON.stringify({ code: 0, data: { five_hours: { limit: "540", used, remaining: "440", available: true } } }), { status: 200 })
    }
    return new Response("{}", { status: 404 })
  }
  try {
    const plugin = await KbotPlugin()
    const mk = (userId) => ({ key: JSON.stringify({ ...CREDENTIAL, utdId: "t5-shared-device", userId }) })
    const a = await plugin.auth.usage(async () => mk("user-A"))
    const b = await plugin.auth.usage(async () => mk("user-B"))
    assert.equal(calls, 2, "不同账号必须各打一次上游，不能吃对方的缓存")
    assert.equal(a.windows[0].amount, 100)
    assert.equal(b.windows[0].amount, 200)
  } finally {
    globalThis.fetch = original
  }
})

test("请求进来时 signal 已 aborted：不打上游，按 499 报取消（BUG #66）", async () => {
  const original = globalThis.fetch
  let upstream = 0
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/harness/models")) return new Response(MODELS_JSON, { status: 200 })
    if (url.includes("/harness/chat/completions")) {
      upstream += 1
      return new Response(sseBody(CHAT_FRAMES), { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    return new Response("{}", { status: 404 })
  }
  try {
    const plugin = await KbotPlugin()
    const loader = await plugin.auth.loader(async () => freshAuth())
    const ac = new AbortController()
    ac.abort()
    const res = await loader.fetch("http://localhost/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "qwen3.8-flash", messages: [{ role: "user", content: "hi" }] }),
      signal: ac.signal,
    })
    assert.equal(upstream, 0, "客户端早已断开，不能再打上游浪费额度")
    assert.equal(res.status, 499)
  } finally {
    globalThis.fetch = original
  }
})

test("登录成功响应完整送达后才清理连接（BUG #67 加固）", async () => {
  const { startLoginPage } = await import("../src/login-page.mjs")
  let url
  const pending = startLoginPage({ open: false, timeoutMs: 8000, onReady: (u) => { url = u } })
  while (!url) await new Promise((r) => setTimeout(r, 20))
  const html = await (await fetch(url)).text()
  const nonce = html.match(/PAGE_NONCE\s*=\s*"([^"]+)"/)[1]
  const res = await fetch(`${url}api/ticket`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-page-nonce": nonce },
    body: JSON.stringify({ ticket: "test-ticket" }),
  })
  const body = await res.json()
  assert.equal(body.ok, true, "成功响应不能被 closeAllConnections 截断")
  const result = await pending
  assert.equal(result.serviceTicket, "test-ticket")
})

test("无时区厂商时间戳按北京时间解析，不随宿主时区漂移（BUG #68）", async () => {
  const { todayClaimEvidence } = await import("../src/activity.mjs")
  const now = Date.parse("2026-12-11T23:00:00+08:00")
  const ev = todayClaimEvidence({ transactions: [{ time: "2026-12-11 20:00:00", title: "每日签到", pointDelta: 5 }] }, now)
  assert.ok(ev, "北京时间晚间流水必须判为今日")
  assert.equal(ev.credit, 5)
})

test("inflight 合并时首个调用方取消不污染其他调用方（BUG #69）", async () => {
  const original = globalThis.fetch
  let release
  globalThis.fetch = (input, init) => new Promise((resolve, reject) => {
    const url = String(input?.url ?? input)
    if (!url.includes("/1/right/credit/usage")) { resolve(new Response("{}", { status: 404 })); return }
    init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))
    release = () => resolve(new Response(JSON.stringify({ code: 0, data: { five_hours: { limit: "540", used: "7", remaining: "533", available: true } } }), { status: 200 }))
  })
  try {
    const plugin = await KbotPlugin()
    const auth = freshAuth()
    const ac = new AbortController()
    const t1 = plugin.auth.usage(async () => auth, {}, { signal: ac.signal })
    await new Promise((r) => setTimeout(r, 10))
    const t2 = plugin.auth.usage(async () => auth)
    setTimeout(() => ac.abort(), 30)
    setTimeout(() => release?.(), 120)
    await assert.rejects(t1)
    const r2 = await t2
    assert.equal(r2.windows[0].amount, 7, "未取消的调用方应重新发起请求并拿到数据")
  } finally {
    globalThis.fetch = original
  }
})

test("checkin 凭据为 JSON null 时返回 inactive 而非崩溃（BUG #70）", async () => {
  const { checkinStatus } = await import("../src/activity.mjs")
  const r = await checkinStatus(async () => ({ key: "null" }))
  assert.equal(r.outcome, "inactive")
})

test("uop 登录链路走宿主注入 fetch（BUG #71）", async () => {
  const original = globalThis.fetch
  let a = 0, b = 0
  globalThis.fetch = async () => { a += 1; return new Response("Nx-invalid", { status: 200 }) }
  configureFetch(async () => { b += 1; return new Response("Nx-invalid", { status: 200 }) })
  try {
    await uopAccessRequest({ method: "cas.test", utdid: "axT79t" }).catch(() => {})
    assert.equal(a, 0, "登录链路不能用全局 fetch 绕过注入传输")
    assert.equal(b, 1)
  } finally {
    configureFetch(null)
    globalThis.fetch = original
  }
})

test("uop 请求挂起有 20s 超时兜底，不永久挂住登录（BUG #72）", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const original = globalThis.fetch
  globalThis.fetch = () => new Promise(() => {})
  try {
    const outcome = uopAccessRequest({ method: "cas.test", utdid: "axT79t" }).then(() => "resolved", (e) => e.message)
    t.mock.timers.tick(20_000)
    assert.match(await outcome, /超时/)
  } finally {
    globalThis.fetch = original
  }
})

test("额度接口 HTTP 401 非 JSON 体也标 expired，不误留坏账号（BUG #75）", async () => {
  const original = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/1/right/credit/usage")) return new Response("need login", { status: 401 })
    return new Response("{}", { status: 404 })
  }
  try {
    const plugin = await KbotPlugin()
    const r = await plugin.auth.usage(async () => freshAuth())
    assert.equal(r.signIn, "expired")
    assert.match(r.error, /401/)
  } finally {
    globalThis.fetch = original
  }
})

/** 起一个真实登录页服务，上游全 fake；返回 {url, nonce, pending, close}。 */
async function loginPageFixture(upstream) {
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = String(input?.url ?? input)
    if (url.startsWith("http://127.0.0.1")) return original(input, init)
    return upstream(url, init)
  }
  let url
  const pending = startLoginPage({ open: false, timeoutMs: 15_000, onReady: (u) => { url = u } })
  while (!url) await new Promise((r) => setTimeout(r, 10))
  const html = await (await original(url)).text()
  const nonce = html.match(/PAGE_NONCE\s*=\s*"([^"]+)"/)[1]
  const post = (path, data) => original(`${url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-page-nonce": nonce },
    body: JSON.stringify(data),
  }).then((r) => r.json())
  return { url, html, nonce, pending, post, restore: () => { globalThis.fetch = original } }
}

test("登录页脚本：二维码过期不叠加轮询、网络异常按钮可恢复（BUG #73/#74）", async () => {
  let tokenSeq = 0
  const fx = await loginPageFixture(async (url) => {
    if (url.includes("getTokenForQrcodeLogin")) {
      tokenSeq += 1
      return new Response(JSON.stringify({ data: { members: { token: "tok" + tokenSeq } } }), { status: 200, headers: { "set-cookie": "p=1" } })
    }
    if (url.includes("getServiceTicketByQrcodeToken")) {
      const token = new URL(url).searchParams.get("token")
      return new Response(JSON.stringify(token === "tok1" ? { status: 50004002 } : { status: 0 }), { status: 200 })
    }
    return new Response("{}", { status: 404 })
  })
  try {
    const scripts = [...fx.html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
    const els = new Map()
    const el = (id) => {
      if (!els.has(id)) els.set(id, { id, style: {}, textContent: "", className: "", innerHTML: "", disabled: false, value: "", handlers: {}, classList: { toggle() {} }, addEventListener(t, f) { this.handlers[t] = f }, focus() {} })
      return els.get(id)
    }
    const intervals = new Map()
    let seq = 0
    let smsFail = false
    const context = vm.createContext({
      document: { getElementById: el, querySelectorAll: () => [] },
      fetch: (u, init) => {
        const abs = new URL(u, fx.url).href
        if (smsFail && abs.includes("/api/sms/send")) return Promise.reject(new Error("network down"))
        return globalThis.fetch(abs, init)
      },
      setInterval: (fn, ms) => { seq += 1; intervals.set(seq, fn); return seq },
      clearInterval: (id) => { intervals.delete(id) },
      setTimeout, clearTimeout, console,
    })
    vm.runInContext(scripts[0], context)
    vm.runInContext(scripts[1], context)
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(intervals.size, 1, "初始只应有一个轮询定时器")
    // 手动触发一次轮询：tok1 过期 → loadQr 重载 → 定时器必须仍是单例
    await [...intervals.values()][0]()
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(intervals.size, 1, "过期重载不得叠加轮询定时器")
    assert.equal(tokenSeq, 2)
    // 网络异常时「获取验证码」按钮必须恢复可用
    smsFail = true
    el("phone").value = "13800138000"
    await el("send").handlers.click()
    assert.equal(el("send").disabled, false, "网络异常后按钮不能永久卡死")
    assert.match(el("msg").textContent, /网络异常/)
    await fx.post("api/ticket", { ticket: "t" })
    await fx.pending
  } finally {
    fx.restore()
  }
})

test("BUG-92: 短信登录成功后 QR 轮询定时器必须停掉，不对已关闭服务空转", async () => {
  const fx = await loginPageFixture(async (url) => {
    if (url.includes("getTokenForQrcodeLogin")) {
      return new Response(JSON.stringify({ data: { members: { token: "tok1" } } }), { status: 200, headers: { "set-cookie": "p=1" } })
    }
    if (url.includes("getServiceTicketByQrcodeToken")) return new Response(JSON.stringify({ status: 0 }), { status: 200 })
    if (url.includes("custom/login/commit")) return new Response(JSON.stringify({ status: 20000, data: "sta-sms" }), { status: 200 })
    return new Response("{}", { status: 404 })
  })
  try {
    const scripts = [...fx.html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
    const els = new Map()
    const el = (id) => {
      if (!els.has(id)) els.set(id, { id, style: {}, textContent: "", className: "", innerHTML: "", disabled: false, value: "", handlers: {}, classList: { toggle() {} }, addEventListener(t, f) { this.handlers[t] = f }, focus() {} })
      return els.get(id)
    }
    const intervals = new Map()
    let seq = 0
    const context = vm.createContext({
      document: { getElementById: el, querySelectorAll: () => [] },
      fetch: (u, init) => globalThis.fetch(new URL(u, fx.url).href, init),
      setInterval: (fn) => { seq += 1; intervals.set(seq, fn); return seq },
      clearInterval: (id) => { intervals.delete(id) },
      setTimeout, clearTimeout, console,
    })
    vm.runInContext(scripts[0], context)
    vm.runInContext(scripts[1], context)
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(intervals.size, 1, "初始只应有一个轮询定时器")
    el("phone").value = "13800138000"
    el("sms").value = "123456"
    await el("login").handlers.click()
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(intervals.size, 0, "短信登录成功后不得残留轮询定时器")
    assert.equal(el("done").style.display, "block")
    await fx.pending
  } finally {
    fx.restore()
  }
})

test("短信发送有服务端 60s 冷却，绕过页面倒计时也刷不动（BUG #76）", async () => {
  const fx = await loginPageFixture(async (url) => {
    if (url.includes("wsg_access")) {
      return new Response(wsgEncrypt(JSON.stringify({ status: "20000", message: "ok" })), { status: 200 })
    }
    return new Response("{}", { status: 404 })
  })
  try {
    const first = await fx.post("api/sms/send", { phone: "13800138000" })
    const second = await fx.post("api/sms/send", { phone: "13800138000" })
    assert.equal(first.ok, true)
    assert.equal(second.ok, false)
    assert.match(second.message, /频繁/)
    await fx.post("api/ticket", { ticket: "t" })
    await fx.pending
  } finally {
    fx.restore()
  }
})

test("BUG-78: 卡片按钮 claim-gift 走 auth.action，usage 声明 actions", async () => {
  await withFakeUpstream(async () => {
    const plugin = await KbotPlugin()
    const usage = await plugin.auth.usage(async () => AUTH)
    assert.ok(Array.isArray(usage.actions), "usage 必须声明 actions 按钮")
    assert.equal(usage.actions[0].id, "claim-gift")
    const r = await plugin.auth.action(async () => AUTH, null, { id: "claim-gift" })
    assert.match(r.message, /7 天/, "领取成功文案带服务端真实天数")
    const unknown = await plugin.auth.action(async () => AUTH, null, { id: "nope" })
    assert.match(unknown.message, /未知操作/)
  })
})

test("BUG-84: QR 轮询并发锁+过期响应丢弃——慢上游不重载掉新二维码", async () => {
  const vm = await import("node:vm")
  const { pageHtml } = await import("../src/login-page.mjs")
  const html = pageHtml("nonce-84")
  const script = html.slice(html.lastIndexOf("<script>") + 8, html.lastIndexOf("</script>"))
  const calls = { qr: 0, poll: [] }
  let seq = 0
  const el = () => ({ textContent: "", className: "", innerHTML: "", value: "", disabled: false, style: {}, focus() {}, addEventListener() {} })
  const timers = new Set()
  const sandbox = {
    document: { getElementById: () => el(), querySelectorAll: () => [] },
    qrcode: () => ({ addData() {}, make() {}, createSvgTag: () => "<svg></svg>" }),
    fetch: async (url) => {
      const u = String(url)
      if (u === "/api/qr") { seq += 1; calls.qr += 1; return { json: async () => ({ token: `T${seq}`, qr: `qr-${seq}` }) } }
      if (u.startsWith("/api/qr/poll")) {
        const token = new URL(u, "http://x").searchParams.get("token")
        calls.poll.push(token)
        if (token === "T1") { await new Promise((r) => setTimeout(r, 2500)); return { json: async () => ({ ticket: "", expired: true }) } }
        return { json: async () => ({ ticket: "", expired: false }) }
      }
      return { json: async () => ({}) }
    },
    setInterval: (fn, ms) => { const id = setInterval(fn, ms); timers.add(id); return id },
    clearInterval: (id) => { timers.delete(id); clearInterval(id) },
    setTimeout, clearTimeout, JSON, encodeURIComponent, URL,
  }
  vm.createContext(sandbox)
  vm.runInContext(script, sandbox)
  await new Promise((r) => setTimeout(r, 6000))
  for (const id of timers) clearInterval(id)
  assert.equal(calls.qr, 2, "只应初始+一次过期重载，旧 token 的 expired 不得再触发重载")
  assert.equal(calls.poll.filter((t) => t === "T1").length, 1, "慢上游期间不得并发重复 poll 同一 token")
})

test("BUG-83: GET /api/* 也挡 DNS rebinding——攻击者 Host 403，回环 Host 正常", async () => {
  const { startLoginPage } = await import("../src/login-page.mjs")
  const http = await import("node:http")
  const fakeFetch = async () => new Response(JSON.stringify({ data: { members: { token: "tok-83" } } }), { status: 200, headers: { "content-type": "application/json" } })
  const page = await new Promise((resolve, reject) => {
    startLoginPage({ open: false, timeoutMs: 1500, fetcher: fakeFetch, onReady: (u) => resolve(new URL(u)) }).catch(reject)
  })
  const req = (host) => new Promise((resolve) => {
    const r = http.request({ hostname: "127.0.0.1", port: page.port, path: "/api/qr", headers: { host } }, (res) => {
      let body = ""
      res.on("data", (c) => { body += c })
      res.on("end", () => resolve({ status: res.statusCode, body }))
    })
    r.on("error", (e) => resolve({ status: 0, body: String(e.message) }))
    r.end()
  })
  const evil = await req("evil.example")
  assert.equal(evil.status, 403, "rebinding Host 必须被挡")
  const good = await req(`127.0.0.1:${page.port}`)
  assert.equal(good.status, 200)
  assert.match(good.body, /tok-83/)
  await new Promise((r) => setTimeout(r, 1700))
})

test("BUG-82: 跨实例注入 fetch 不串扰——实例A的请求只走A的传输", async () => {
  let a = 0, b = 0
  const mk = (tag) => async () => {
    if (tag === "A") a += 1; else b += 1
    return new Response(JSON.stringify({ code: 0, data: { current_credits: "1" } }), { status: 200 })
  }
  const pA = await KbotPlugin({}, { fetch: mk("A") })
  const pB = await KbotPlugin({}, { fetch: mk("B") })
  await pA.auth.usage(async () => freshAuth())
  assert.equal(a, 1, "实例A必须走自己的注入 fetch")
  assert.equal(b, 0, "实例B的传输不能被A借用")
  await pB.auth.usage(async () => freshAuth())
  assert.equal(b, 1)
})

test("BUG-81: 并发双击领取合并为一次上游 POST", async () => {
  const original = globalThis.fetch
  let posts = 0
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/gift/claim")) {
      posts += 1
      await new Promise((r) => setTimeout(r, 30))
      return new Response(wsgEncrypt(JSON.stringify({ code: 2000000, data: { status: "CLAIMED", days: 7 } })), { status: 200 })
    }
    return new Response("{}", { status: 404 })
  }
  try {
    const plugin = await KbotPlugin()
    const [a, b] = await Promise.all([
      plugin.auth.action(async () => AUTH, null, { id: "claim-gift" }),
      plugin.auth.action(async () => AUTH, null, { id: "claim-gift" }),
    ])
    assert.equal(posts, 1, "并发双击应共享同一上游请求")
    assert.match(a.message, /7 天/)
    assert.equal(a.message, b.message)
  } finally {
    globalThis.fetch = original
  }
})

test("BUG-78: checkin 组合 bill 实证——usage 无流水但 todayGifted>0 → done", async () => {
  const original = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/1/right/credit/usage")) return new Response(JSON.stringify({ code: 0, data: { current_credits: "100" } }), { status: 200 })
    if (url.includes("/1/right/bill")) return new Response(JSON.stringify({ data: { data: { todayGifted: 30 } } }), { status: 200 })
    return new Response("{}", { status: 404 })
  }
  try {
    const plugin = await KbotPlugin()
    const r = await plugin.auth.checkin(async () => AUTH)
    assert.equal(r.outcome, "done")
    assert.equal(r.credit, 30)
  } finally {
    globalThis.fetch = original
  }
})

test("BUG-98: 并发登录页传输随实例，A 页上游不被 B 实例 fetcher 接管", async () => {
  const calls = { A: 0, B: 0 }
  const qrResponse = () => new Response(JSON.stringify({ data: { members: { token: "tok-" + Math.random().toString(36).slice(2) } } }), { status: 200, headers: { "content-type": "application/json", "set-cookie": "c=1; Path=/" } })
  let urlA = "", urlB = ""
  const pA = startLoginPage({ open: false, fetcher: async () => { calls.A += 1; return qrResponse() }, onReady: (u) => { urlA = u }, timeoutMs: 1500 })
  const pB = startLoginPage({ open: false, fetcher: async () => { calls.B += 1; return qrResponse() }, onReady: (u) => { urlB = u }, timeoutMs: 1500 })
  const settled = Promise.allSettled([pA, pB])
  try {
    await new Promise((r) => setTimeout(r, 200))
    const res = await fetch(urlA + "api/qr")
    const json = await res.json()
    assert.ok(json.token, "A 页应拿到二维码 token")
    assert.equal(calls.A, 1, "A 页上游必须走 A 实例 fetcher")
    assert.equal(calls.B, 0, "B 实例 fetcher 不得接管 A 页")
  } finally {
    await settled // 超时收尾关闭两个本地服务，不留 listening socket
  }
})

test("BUG-96: LevelDB 压实后账号在 .ldb 也能导入；.log 新值优先于旧表", () => {
  const root = mkdtempSync(join(tmpdir(), "kbot-bug96-"))
  try {
    const store = join(root, "Default", "Local Extension Settings", "extfixture")
    mkdirSync(store, { recursive: true })
    const account = { nickname: "夹具账号", uId: "10001", utdId: "axT79fixture", kps_wg: "kps-fixture", sign_wg: "sign-fixture", vcode: "1700000000000", service_ticket: "st-fixture" }
    const json = JSON.stringify(account)
    // 压实后：.log 只剩无关写入，账号全在 .ldb —— 修复前误报「没有登录账号」。
    writeFileSync(join(store, "000003.log"), '{"unrelated":"noise"}')
    writeFileSync(join(store, "000005.ldb"), "table-header " + json + " trailer")
    const a = readAccount(root)
    assert.equal(a.userId, "10001")
    assert.equal(a.utdId, "axT79fixture")
    assert.equal(a.kpsWg, "kps-fixture")
    // .log 有新值时必须优先，不能被旧表覆盖。
    writeFileSync(join(store, "000003.log"), json.replace("kps-fixture", "kps-NEW"))
    writeFileSync(join(store, "000005.ldb"), "table-header " + json.replace("kps-fixture", "kps-OLD") + " trailer")
    assert.equal(readAccount(root).kpsWg, "kps-NEW")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
