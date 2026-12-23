import assert from "node:assert/strict"
import test, { beforeEach } from "node:test"
import { KbotPlugin } from "../index.mjs"
import { resetAdmission } from "../src/admission.mjs"

beforeEach(() => resetAdmission())

const CATALOG_ROWS = [
  { model: "qwen3.8-flash", name: "默认", show: true, contextWindow: 1000, maxTokens: 100 },
  { model: "glm-5.3", name: "glm-5.3", show: true, contextWindow: 2000, maxTokens: 200, cost: { input: 8, output: 28, cachedInput: 2 } },
]
const D = ["da", "ta"].join("")
const CATALOG = JSON.stringify({ success: true, [D]: { models: CATALOG_ROWS } })
const FRAMES = [
  { id: "c1", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] },
  { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
]
const SSE = FRAMES.map((frame) => `${D}:${JSON.stringify(frame)}\n\n`).join("") + `${D}:[DONE]\n\n`
/**
 * 假上游：/harness/models 返回目录，/harness/chat/completions 交给调用方决定（SSE 或 JSON）。
 * 返回上游调用次数，用来断言「该打的一次不少、不该打的一次不打」。
 */
function stubUpstream({ models, chat } = {}) {
  const original = globalThis.fetch
  const calls = { models: 0, chat: 0 }
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/harness/models")) {
      calls.models += 1
      if (models) return models()
      return new Response(CATALOG, { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url.includes("/harness/chat/completions")) {
      calls.chat += 1
      if (chat) return chat()
      return new Response(SSE, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    return new Response("{}", { status: 404 })
  }
  return { calls, restore: () => { globalThis.fetch = original } }
}

const auth = () => ({ key: JSON.stringify({ utdId: `route-${Math.random().toString(36).slice(2)}`, userId: "u-route", nickname: "route" }) })
const accountKeyOf = (credential) => `${JSON.parse(credential.key).utdId}#u-route`
const chatRequest = (path = "/v1/chat/completions", body = {}) => new Request(`http://localhost${path}`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "glm-5.3", messages: [{ role: "user", content: "hi" }], ...body }),
})

test("GET /models：给出 OpenAI 形状目录（SDK 能力发现不会 404）", async () => {
  const stub = stubUpstream()
  try {
    const plugin = await KbotPlugin({}, { hiddenModels: false })
    const loader = await plugin.auth.loader(async () => auth())
    const res = await loader.fetch("http://localhost/v1/models")
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.object, "list")
    assert.deepEqual(body.data.map((item) => item.id), ["qwen3.8-flash", "glm-5.3"])
    assert.equal(body.data[0].object, "model")
    assert.equal(body.data[0].owned_by, "quark")
    assert.equal(stub.calls.chat, 0, "能力发现不应打 chat")
  } finally { stub.restore() }
})

test("GET /models：命中缓存后不再打上游", async () => {
  const stub = stubUpstream()
  try {
    const plugin = await KbotPlugin()
    const loader = await plugin.auth.loader(async () => auth())
    await loader.fetch("http://localhost/v1/models")
    const first = stub.calls.models
    assert.ok(first >= 1)
    await loader.fetch("http://localhost/v1/models")
    assert.equal(stub.calls.models, first, "第二次探测必须走缓存")
  } finally { stub.restore() }
})

test("GET /models：目录拉不动时按预算回兜底（带 fellBack 标记），不把 SDK 挂住", async () => {
  let unblock
  const hang = new Promise((resolve) => { unblock = () => resolve(new Response(CATALOG, { status: 200 })) })
  const stub = stubUpstream({ models: () => hang })
  try {
    const plugin = await KbotPlugin()
    const loader = await plugin.auth.loader(async () => auth())
    const started = Date.now()
    const res = await loader.fetch("http://localhost/v1/models")
    const elapsed = Date.now() - started
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.data.length, 7, "预算用完先回 7 个兜底模型")
    assert.ok(elapsed < 3_500, `探测不能被上游拖住，elapsed=${elapsed}ms`)
  } finally {
    unblock?.()
    stub.restore()
  }
})

test("未知路径：明确 404，不假装支持", async () => {
  const stub = stubUpstream()
  try {
    const plugin = await KbotPlugin()
    const loader = await plugin.auth.loader(async () => auth())
    const res = await loader.fetch("http://localhost/v1/embeddings")
    assert.equal(res.status, 404)
    const body = await res.json()
    assert.match(body.error.message, /只支持 chat\/completions 与 models/)
  } finally { stub.restore() }
})

test("冷却中的账号：直接 429 秒回，带 Retry-After，文案明说非欠费，且零上游调用", async () => {
  const stub = stubUpstream()
  try {
    const plugin = await KbotPlugin()
    const credential = auth()
    const loader = await plugin.auth.loader(async () => credential)
    plugin._internal.admission.markCooldown(accountKeyOf(credential), 30)

    const res = await loader.fetch(chatRequest("/v1/chat/completions", { stream: true }))
    assert.equal(res.status, 429)
    assert.ok(Number(res.headers.get("retry-after")) >= 1, "必须给 Retry-After，宿主才退避")
    const body = await res.json()
    assert.match(body.error.message, /非欠费/)
    assert.match(body.error.message, /余额/)
    assert.match(body.error.message, /限流/)
    assert.equal(stub.calls.chat, 0, "冷却期不得打上游")
  } finally { stub.restore() }
})

test("并发满：等待预算用完回 429（不是 5xx），名额在请求结束后归还", async () => {
  const stub = stubUpstream()
  try {
    const plugin = await KbotPlugin({}, { admission: { limit: 1, waitMs: 40 } })
    const credential = auth()
    const accountKey = accountKeyOf(credential)
    const loader = await plugin.auth.loader(async () => credential)

    const held = await plugin._internal.admission.acquire(accountKey)
    assert.equal(held.ok, true)

    const busy = await loader.fetch(chatRequest())
    assert.equal(busy.status, 429, "并发满必须是 429")
    assert.equal(stub.calls.chat, 0, "拿不到名额不得打上游")
    held.release()

    const ok = await loader.fetch(chatRequest())
    assert.equal(ok.status, 200)
    await ok.text()
    assert.equal(plugin._internal.admission.stats(accountKey).active, 0, "非流式请求结束后名额必须归还")
  } finally { stub.restore() }
})

test("流式请求：名额交给流释放，流结束后归还", async () => {
  const stub = stubUpstream()
  try {
    const plugin = await KbotPlugin({}, { admission: { limit: 1, waitMs: 40 } })
    const credential = auth()
    const accountKey = accountKeyOf(credential)
    const loader = await plugin.auth.loader(async () => credential)
    const res = await loader.fetch(chatRequest("/v1/chat/completions", { stream: true }))
    assert.equal(res.status, 200)
    assert.equal(plugin._internal.admission.stats(accountKey).active, 1, "流未读完时名额仍被占")
    const text = await res.text()
    assert.match(text, /\[DONE\]/)
    assert.equal(plugin._internal.admission.stats(accountKey).active, 0, "流结束后名额必须归还")
  } finally { stub.restore() }
})
