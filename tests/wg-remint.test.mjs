import assert from "node:assert/strict"
import test from "node:test"
import { chat, listModels, wgMint, wgRetryable } from "../src/harness.mjs"

const ACCOUNT = {
  nickname: "n",
  userId: "u1",
  utdId: "ut-stored",
  serviceTicket: "ticket-abc",
  kpsWg: "stored-kps",
  signWg: "stored-sign",
  vcode: "stored-vcode",
}

const needLogin = () => new Response(JSON.stringify({ errorCode: "10007", errorMsg: "need login!", success: false }), {
  status: 403,
  headers: { "content-type": "application/json" },
})

const catalog = (rows) => new Response(JSON.stringify({ success: true, data: { models: rows } }), {
  status: 200,
  headers: { "content-type": "application/json" },
})

const sse = () => new Response(
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" } }] })}\n\n` +
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n` +
  "data: [DONE]\n\n",
  { status: 200, headers: { "content-type": "text/event-stream" } },
)

/** 记录每次请求的 wg 头，模拟「落盘三元组过期 → 现算的能过」的线上行为。 */
function stubFetch({ failTimes = 1, failResponse = needLogin, okResponse }) {
  const seen = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const headers = init?.headers ?? {}
    seen.push({ vcode: headers["x-u-vcode"], kps: headers["x-u-kps-wg"], sign: headers["x-u-sign-wg"] })
    if (seen.length <= failTimes) return failResponse()
    return okResponse()
  }
  return { seen, restore: () => { globalThis.fetch = original } }
}

test("wgMint：用 ticket/uid/nickname 现算三元组，且与落盘值不同", () => {
  const minted = wgMint(ACCOUNT)
  assert.equal(typeof minted.kpsWg, "string")
  assert.equal(typeof minted.signWg, "string")
  assert.ok(minted.vcode && minted.vcode !== ACCOUNT.vcode)
  assert.notEqual(minted.kpsWg, ACCOUNT.kpsWg)
  assert.notEqual(minted.signWg, ACCOUNT.signWg)
})

test("wgRetryable：只对鉴权类错误、且只在还没现算过时重试", () => {
  const auth = Object.assign(new Error("need login!"), { status: 403 })
  assert.equal(wgRetryable(ACCOUNT, auth), true)
  assert.equal(wgRetryable({ ...ACCOUNT, serviceTicket: "" }, auth), false, "没有 ticket 无法现算")
  assert.equal(wgRetryable({ ...ACCOUNT, wgMinted: true }, auth), false, "只能自愈一次，避免死循环")
  assert.equal(wgRetryable(ACCOUNT, Object.assign(new Error("boom"), { status: 500 })), false, "5xx 不是鉴权问题")
  assert.equal(wgRetryable(ACCOUNT, Object.assign(new Error("llm model not found"), { status: 502 })), false, "模型不存在不重试")
})

test("目录：落盘 wg 过期（403 need login）时自动现算重试一次并成功", async () => {
  const stub = stubFetch({ okResponse: () => catalog([{ model: "qwen3.8-flash", show: true }]) })
  try {
    const rows = await listModels(ACCOUNT)
    assert.deepEqual(rows.map((r) => r.model), ["qwen3.8-flash"])
    assert.equal(stub.seen.length, 2, "应当只重试一次")
    assert.equal(stub.seen[0].vcode, "stored-vcode", "第一次必须先用落盘三元组")
    assert.notEqual(stub.seen[1].vcode, "stored-vcode", "第二次必须换成现算的 vcode")
    assert.notEqual(stub.seen[1].kps, "stored-kps", "第二次必须换成现算的 kpsWg")
  } finally { stub.restore() }
})

test("对话：落盘 wg 过期时自动现算重试，流式回答不丢", async () => {
  const stub = stubFetch({ okResponse: sse })
  try {
    const result = await chat(ACCOUNT, { model: "qwen3.8-flash", messages: [{ role: "user", content: "hi" }], onDelta: () => {} })
    assert.equal(result.text, "hi")
    assert.equal(stub.seen.length, 2)
    assert.notEqual(stub.seen[1].vcode, "stored-vcode")
  } finally { stub.restore() }
})

test("非鉴权错误一律不重发（避免双倍计费）", async () => {
  const stub = stubFetch({
    failTimes: 1,
    failResponse: () => new Response(JSON.stringify({ errorCode: "PARAM_INVALID", errorMsg: "invalid request body" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    }),
  })
  try {
    await assert.rejects(() => chat(ACCOUNT, { model: "qwen3.8-flash", messages: [{ role: "user", content: "hi" }], onDelta: () => {} }))
    assert.equal(stub.seen.length, 1, "400 只打一次")
  } finally { stub.restore() }
})