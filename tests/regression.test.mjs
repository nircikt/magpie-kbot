import test from "node:test"
import assert from "node:assert/strict"

import { isAuthFailure, isInsufficient, parseErrorPayload, wgOf, listModels, openChatStream, readUsage, readDailyBill, claimMemberGift, consumeChatStream, TOTAL_MS } from "../src/harness.mjs"
import { evaluateActivity, todayClaimEvidence, claimGiftStatus } from "../src/activity.mjs"
import { signatureText, signRequest, uopSignatureText } from "../src/signer.mjs"
import { KbotPlugin } from "../index.mjs"
import { jsonCompletion, encodeUsageChunk, resolveFinishReason } from "../src/protocol.mjs"
import { startLoginPage } from "../src/login-page.mjs"
import { readAccount } from "../src/account.mjs"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import http from "node:http"
import { tmpdir } from "node:os"
import { join as pathJoin } from "node:path"

// BUG-111 共用：造一个夸克账号存储夹具（多扩展目录），用完即删。
function withAccountStore(dirs, fn) {
  const root = mkdtempSync(pathJoin(tmpdir(), "kbot-acct-"))
  try {
    const store = pathJoin(root, "Default", "Local Extension Settings")
    for (const [ext, fields] of Object.entries(dirs)) {
      const d = pathJoin(store, ext)
      mkdirSync(d, { recursive: true })
      const text = Object.entries(fields).map(([k, v]) => `"${k}":"${v}"`).join(",")
      writeFileSync(pathJoin(d, "000001.log"), `{"payload":{${text}}}`, "utf8")
    }
    return fn(root)
  } finally { rmSync(root, { recursive: true, force: true }) }
}

const FULL_ACCOUNT = { nickname: "完整账号", uId: "100200300", utdId: "axT79full0000000000", kps_wg: "KPSFULL", sign_wg: "SIGNFULL", vcode: "1796000000000", service_ticket: "stafull", uid_wsg: "UIDFULL" }
const PARTIAL_ACCOUNT = { nickname: "残缺账号", uId: "999888777", utdId: "axT79partial0000000" }

test("BUG-111: 排序靠前的残缺账号目录不能遮蔽完整账号", () => {
  withAccountStore({ extA: PARTIAL_ACCOUNT, extB: FULL_ACCOUNT }, (root) => {
    const a = readAccount(root)
    assert.equal(a.nickname, "完整账号", "必须选中带 wg 三元组的完整账号")
    assert.equal(a.userId, "100200300")
    assert.equal(a.kpsWg, "KPSFULL")
    assert.equal(a.signWg, "SIGNFULL")
    assert.equal(a.vcode, "1796000000000")
  })
})

test("BUG-111: 只有残缺/没有账号时仍如实报错，不谎报成功", () => {
  withAccountStore({ extC: PARTIAL_ACCOUNT }, (root) => {
    assert.throws(() => readAccount(root), /缺少字段/, "真残缺必须报缺少字段")
  })
  withAccountStore({ extD: { other: "x" } }, (root) => {
    assert.throws(() => readAccount(root), /没有登录账号/, "无账号必须报没有登录账号")
  })
  withAccountStore({ extB: FULL_ACCOUNT }, (root) => {
    assert.equal(readAccount(root).nickname, "完整账号", "单一完整账号照常导入")
  })
})

// BUG-116：JSON null/字符串/数字/布尔/数组都能解析成功，body.model 会崩；必须在边界 400。
test("BUG-116: 非对象请求体必须 400 且零 chat 上游，不得抛 TypeError 崩 loader", async () => {
  const { call } = await withStubLoader()
  for (const [label, body] of [["null", null], ["字符串", "hello"], ["数字", 123], ["数组", []], ["布尔", true]]) {
    const r = await call(body)
    assert.equal(r.status, 400, `${label} 必须 400`)
    assert.equal(r.calls, 0, `${label} 不得打 chat 上游`)
    assert.equal(r.error, "请求体必须是 JSON 对象", `${label} 文案`)
  }
  const empty = await call({})
  assert.equal(empty.status, 400)
  assert.equal(empty.error, "缺少 model 字段")
  const ok = await call({ model: "m1", messages: [{ role: "user", content: "hi" }] })
  assert.equal(ok.status, 200)
  assert.equal(ok.calls, 1)
})

// BUG-115：领取单飞 Map 必须进程级共享——宿主加载两份模块副本，模块级 Map 会让跨副本并发重复 POST。
test("BUG-115: 两份模块副本并发领取同一账号只打一次上游 POST", async () => {
  const a = await import("../src/activity.mjs?copy=a")
  const b = await import("../src/activity.mjs?copy=b")
  let calls = 0
  const fetcher = async (url) => {
    if (String(url).includes("/gift/claim")) {
      calls += 1
      await new Promise((r) => setTimeout(r, 60))
      return new Response(JSON.stringify({ code: 0, data: { status: "CLAIMED", days: 30 } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response("{}", { status: 404 })
  }
  const auth = { key: JSON.stringify({ utdId: "axT79claimtest00001", userId: "9101", nickname: "c", kpsWg: "K", signWg: "S", vcode: "1" }) }
  const getAuth = async () => auth

  calls = 0
  const same = await Promise.all([a.claimGiftStatus(getAuth, { fetcher }), a.claimGiftStatus(getAuth, { fetcher })])
  assert.equal(calls, 1, "同副本并发必须单飞")
  assert.equal(same[0].message, same[1].message)

  calls = 0
  const cross = await Promise.all([a.claimGiftStatus(getAuth, { fetcher }), b.claimGiftStatus(getAuth, { fetcher })])
  assert.equal(calls, 1, "跨副本并发也必须单飞（globalThis 共享）")
  assert.equal(cross[0].message, cross[1].message)
  assert.match(cross[0].message, /已领取 AI 会员赠送 30 天/)
})

// BUG-114：厂商没报的字段是「未知」，裸 Number(null/"")=0 会伪造已耗尽窗口、balance:0、resetsAt:0。
test("BUG-114: current_credits/next_grant_at 为 null 或空串时不得伪造 0", async () => {
  let payload = {}
  const stub = async (url) => {
    if (String(url).includes("/right/credit/usage")) {
      return new Response(JSON.stringify({ code: 0, data: payload }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response("{}", { status: 404 })
  }
  const plugin = await KbotPlugin({}, { fetch: stub })
  let n = 0
  const ask = async (data) => {
    payload = data
    n += 1
    const auth = { key: JSON.stringify({ utdId: `axT79n${String(n).padStart(16, "0")}`, userId: String(2000 + n), nickname: "n", kpsWg: "K", signWg: "S", vcode: "1" }) }
    return plugin.auth.usage(async () => auth)
  }

  for (const [label, data] of [
    ["缺失", { monthly_credits: 540 }],
    ["null", { monthly_credits: 540, current_credits: null }],
    ["空串", { monthly_credits: 540, current_credits: "" }],
  ]) {
    const r = await ask(data)
    assert.equal(r.balance, undefined, `${label} 不得报 balance:0（0=已耗尽）`)
    assert.deepEqual(r.windows, [], `${label} 不得伪造 used:100 的窗口`)
  }

  const reset = await ask({ monthly_credits: 540, current_credits: 100, next_grant_at: null })
  assert.equal(reset.windows[0].resetsAt, undefined, "next_grant_at 为 null 不得报 resetsAt:0（1970）")
  assert.equal(reset.windows[0].used, 81.48, "真实数值仍原样上报")

  const ok = await ask({ monthly_credits: 540, current_credits: 100 })
  assert.equal(ok.balance, 100)
  assert.equal(ok.windows[0].display, "剩余 100 / 540")

  const win = await ask({ five_hours: { limit: 540, remaining: 539.68, reset_at: 1765500000 }, current_credits: 100 })
  assert.equal(win.windows[0].used, undefined, "厂商没报 used 就省略，绝不填 0")
  // BUG #119：原断言把秒级值原样锁死（1765500000 → 卡片显示 1970），正是 #119 的 bug 本身。
  // 契约 §P4.3 的 <1e11 判定要求归一到毫秒，与 activity.mjs 的 #94 同口径。
  assert.equal(win.windows[0].resetsAt, 1765500000000)
})

// BUG-121：目录里一个坏行不得连坐整份厂商目录（原先 null 项抛 TypeError → 全量退兜底）。
test("BUG-121: 模型目录坏行只跳过该行，非数组当空目录，真实模型不得丢失", async () => {
  const GOOD = [
    { model: "vendor-a", name: "Vendor A", show: true },
    { model: "vendor-b", name: "Vendor B", show: true, deepThinking: true },
    { model: "vendor-c", name: "Vendor C", show: true },
  ]
  const catalog = async (models) => {
    const stub = async (url) => {
      if (String(url).includes("/harness/models")) {
        return new Response(JSON.stringify({ data: { models } }), { status: 200, headers: { "content-type": "application/json" } })
      }
      return new Response("{}", { status: 200 })
    }
    const plugin = await KbotPlugin({}, { fetch: stub })
    const utdId = `axT79c${Math.random().toString(36).slice(2, 10)}`
    const auth = { key: JSON.stringify({ utdId, userId: "c121", nickname: "t", kpsWg: "k", signWg: "s", vcode: "v" }) }
    const loader = await plugin.auth.loader(async () => auth)
    const r = await loader.fetch("https://browser-agent-api.quark.cn/v1/models")
    const list = await r.json()
    return list.data.map((m) => m.id).filter((id) => id.startsWith("vendor-"))
  }

  assert.deepEqual(await catalog([GOOD[0], null, GOOD[1], GOOD[2]]), ["vendor-a", "vendor-b", "vendor-c"], "null 坏行只跳过该行")
  assert.deepEqual(await catalog([GOOD[0], undefined, GOOD[1], GOOD[2]]), ["vendor-a", "vendor-b", "vendor-c"], "undefined 坏行只跳过该行")
  assert.deepEqual(await catalog([GOOD[0], "junk", GOOD[1], GOOD[2]]), ["vendor-a", "vendor-b", "vendor-c"], "字符串坏行只跳过该行")
  assert.deepEqual(await catalog([GOOD[0], ["arr"], GOOD[1], GOOD[2]]), ["vendor-a", "vendor-b", "vendor-c"], "数组坏行只跳过该行")
  assert.deepEqual(await catalog([GOOD[0], { model: 42 }, GOOD[1], GOOD[2]]), ["vendor-a", "vendor-b", "vendor-c"], "非字符串 model 跳过")
  assert.deepEqual(await catalog(GOOD), ["vendor-a", "vendor-b", "vendor-c"], "干净目录基线不变")
  // 非数组 = 空目录 → 合法兜底（不是异常路径），真实模型数为 0 属预期。
  assert.deepEqual(await catalog({ "0": GOOD[0] }), [], "models 非数组当空目录")
  assert.deepEqual(await catalog("junk"), [], "models 字符串当空目录")
})

// BUG-119：resetsAt 必须是毫秒。厂商给秒时直接透传会让卡片把重置时间显示成 1970。
test("BUG-119: reset_at/next_grant_at 秒级归一到毫秒，毫秒原样，缺失省略", async () => {
  let payload = {}
  const stub = async (url) => {
    if (String(url).includes("/right/credit/usage")) {
      return new Response(JSON.stringify({ code: 0, data: payload }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response("{}", { status: 404 })
  }
  const plugin = await KbotPlugin({}, { fetch: stub })
  let n = 0
  const ask = async (data) => {
    payload = data
    n += 1
    const auth = { key: JSON.stringify({ utdId: `axT79e${String(n).padStart(16, "0")}`, userId: String(3000 + n), nickname: "e", kpsWg: "K", signWg: "S", vcode: "1" }) }
    return plugin.auth.usage(async () => auth)
  }
  const MS = 1797085944746
  const SEC = Math.floor(MS / 1000)

  const sec = await ask({
    five_hours: { available: true, used: 10, remaining: 530, limit: 540, reset_at: SEC },
    week: { available: true, used: 100, remaining: 1100, limit: 1200, reset_at: SEC },
    month: { available: true, used: 100, remaining: 1900, limit: 2000, reset_at: SEC },
  })
  assert.equal(sec.windows.length, 3)
  for (const w of sec.windows) {
    assert.equal(w.resetsAt, SEC * 1000, `${w.name} 秒级必须归一到毫秒`)
    assert.ok(w.resetsAt > 1e12, `${w.name} 不得落在 1970`)
  }

  const ms = await ask({ five_hours: { available: true, used: 10, remaining: 530, limit: 540, reset_at: MS } })
  assert.equal(ms.windows[0].resetsAt, MS, "毫秒值必须原样透传")

  const fbSec = await ask({ monthly_credits: 2000, current_credits: 1900, next_grant_at: SEC })
  assert.equal(fbSec.windows[0].resetsAt, SEC * 1000, "总额回退路径同样要归一")

  const fbMs = await ask({ monthly_credits: 2000, current_credits: 1900, next_grant_at: MS })
  assert.equal(fbMs.windows[0].resetsAt, MS)

  const missing = await ask({ five_hours: { available: true, used: 10, remaining: 530, limit: 540 } })
  assert.equal(missing.windows[0].resetsAt, undefined, "缺失必须省略，不得填 0")
})

// BUG-113：上游真实 finish_reason 不得被 tool_calls 推断覆盖（截断的工具调用会被当完整结果执行）。
test("BUG-113: 有 tool_calls 时上游 length/content_filter 必须保留，stop/缺失才推断 tool_calls", () => {
  const tc = [{ id: "t1", type: "function", function: { name: "read_file", arguments: '{"path":"/a/b' } }]
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
  const reasonOf = (toolCalls, finishReason) => jsonCompletion("id1", "m1", "", usage, toolCalls, "", finishReason).choices[0].finish_reason
  assert.equal(reasonOf(tc, "length"), "length", "截断必须保留 length")
  assert.equal(reasonOf(tc, "content_filter"), "content_filter", "内容过滤必须保留")
  assert.equal(reasonOf(tc, "stop"), "tool_calls", "上游 stop 且有工具调用才推断 tool_calls")
  assert.equal(reasonOf(tc, undefined), "tool_calls")
  assert.equal(reasonOf(null, "length"), "length", "纯文本路径不回归（#97）")
  assert.equal(reasonOf(null, undefined), "stop")
  assert.equal(resolveFinishReason("null", true), "tool_calls", "字符串 null 视为未表态")
  assert.equal(resolveFinishReason("", false), "stop")
})

test("BUG-113: 流式客户端可见 finish_reason 与非流式同规则", async () => {
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
  for (const [upstream, expected] of [["length", "length"], ["content_filter", "content_filter"], ["stop", "tool_calls"]]) {
    const stub = async (url) => {
      if (String(url).includes("/harness/models")) {
        return new Response(JSON.stringify({ data: { models: [{ model: "m1", name: "M1", show: true }] } }), { status: 200, headers: { "content-type": "application/json" } })
      }
      const frames = [
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: "f", arguments: "{}" } }] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: upstream }], usage },
      ]
      const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n"
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    const plugin = await KbotPlugin({}, { fetch: stub })
    const loader = await plugin.auth.loader(async () => ({ key: JSON.stringify({ utdId: "axT79test0000000000", userId: "1", nickname: "t" }) }))
    const r = await loader.fetch(new Request("https://browser-agent-api.quark.cn/v1/chat/completions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m1", stream: true, messages: [{ role: "user", content: "hi" }] }),
    }))
    const text = await r.text()
    const reasons = [...text.matchAll(/"finish_reason":"?([a-z_]+)"?/g)].map((m) => m[1]).filter((v) => v !== "null")
    assert.deepEqual(reasons, [expected], `上游 ${upstream} 客户端必须看到 ${expected}`)
  }
})

// BUG-112 共用：带桩传输的插件 loader，记录真正打上游的请求体。
async function withStubLoader() {
  const captured = []
  const stub = async (url, init) => {
    if (String(url).includes("/harness/models")) {
      return new Response(JSON.stringify({ data: { models: [{ model: "m1", name: "M1", show: true }] } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    captured.push(JSON.parse(init.body))
    const sse = 'data: {"id":"x","object":"chat.completion.chunk","choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\n'
      + 'data: {"id":"x","object":"chat.completion.chunk","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n'
      + 'data: [DONE]\n\n'
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const plugin = await KbotPlugin({}, { fetch: stub })
  const loader = await plugin.auth.loader(async () => ({ key: JSON.stringify({ utdId: "axT79test0000000000", userId: "123456", nickname: "t" }) }))
  const call = async (body) => {
    captured.length = 0
    const r = await loader.fetch(new Request("https://browser-agent-api.quark.cn/v1/chat/completions", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }))
    const text = await r.text()
    return { status: r.status, calls: captured.length, sent: captured[0]?.messages, error: /"error"/.test(text) ? JSON.parse(text).error?.message : "" }
  }
  return { call, loader, captured }
}

// BUG-118：fetch(input, init) 必须把 init 覆盖合并到 Request 上——取消信号/body/headers 都不能被丢掉。
test("BUG-118: loader.fetch(Request, init) 尊重 init 的取消信号与 body 覆盖，构造失败给 400", async () => {
  const { loader, captured } = await withStubLoader()
  const URL_CHAT = "https://browser-agent-api.quark.cn/v1/chat/completions"
  const base = { model: "m1", messages: [{ role: "user", content: "hi" }] }
  const req = () => new Request(URL_CHAT, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(base) })

  captured.length = 0
  const ac = new AbortController(); ac.abort()
  const cancelled = await loader.fetch(req(), { signal: ac.signal })
  assert.equal(cancelled.status, 499, "init 里已取消的信号必须短路，不打上游计费")
  assert.equal(captured.length, 0)

  captured.length = 0
  const overridden = await loader.fetch(req(), { method: "POST", body: JSON.stringify({ ...base, messages: [{ role: "user", content: "init-override" }] }) })
  assert.equal(overridden.status, 200)
  assert.equal(captured.length, 1)
  assert.equal(captured[0].messages.at(-1).content, "init-override", "init 的 body 必须覆盖 Request 自带的 body")

  captured.length = 0
  const own = new AbortController(); own.abort()
  const ownSignal = await loader.fetch(new Request(URL_CHAT, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(base), signal: own.signal }))
  assert.equal(ownSignal.status, 499, "Request 自带的已取消信号同样必须短路")
  assert.equal(captured.length, 0)

  captured.length = 0
  const consumed = req()
  await consumed.text()
  const broken = await loader.fetch(consumed)
  assert.equal(broken.status, 400, "body 已消费的 Request 必须 400，不得抛给宿主")
  assert.equal(captured.length, 0)
  assert.match((await broken.json()).error.message, /请求无法构造/)
})

test("BUG-112: 畸形 messages 必须 400 且不打上游，不得抛 TypeError 崩 loader", async () => {
  const { call } = await withStubLoader()
  for (const [label, body, re] of [
    ["缺失", { model: "m1" }, /非空数组/],
    ["空数组", { model: "m1", messages: [] }, /非空数组/],
    ["字符串", { model: "m1", messages: "hello" }, /非空数组/],
    ["数字", { model: "m1", messages: 42 }, /非空数组/],
    ["null 项", { model: "m1", messages: [null] }, /带 role/],
    ["无 role 项", { model: "m1", messages: [{ content: "hi" }] }, /带 role/],
    ["过滤后为空", { model: "m1", messages: [{ role: "user", content: "" }] }, /过滤后为空/],
  ]) {
    const r = await call(body)
    assert.equal(r.status, 400, `${label} 必须 400`)
    assert.equal(r.calls, 0, `${label} 不得打上游（白花计费请求）`)
    assert.match(r.error, re, `${label} 错误文案`)
  }
})

test("BUG-112: 正常消息、文本数组与 tool 消息不受校验影响", async () => {
  const { call } = await withStubLoader()
  const plain = await call({ model: "m1", messages: [{ role: "user", content: "hi" }] })
  assert.equal(plain.status, 200)
  assert.equal(plain.calls, 1)
  assert.deepEqual(plain.sent, [{ role: "user", content: "hi" }])

  const parts = await call({ model: "m1", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })
  assert.equal(parts.status, 200)
  assert.deepEqual(parts.sent, [{ role: "user", content: "hi" }], "文本数组必须拼成字符串")

  const tools = await call({ model: "m1", messages: [
    { role: "user", content: "hi" },
    { role: "assistant", content: "", tool_calls: [{ id: "t1", type: "function", function: { name: "f", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "t1", content: "ok" },
  ] })
  assert.equal(tools.status, 200)
  assert.equal(tools.sent.length, 3, "空 content 的 assistant(tool_calls) 与 tool 消息不得被过滤掉")
  assert.equal(tools.sent[2].tool_call_id, "t1")
})

// BUG-110 共用：起一个不打开浏览器的本地登录页，注入桩传输，取出页面 nonce。
async function withLoginPage(fn) {
  let url = ""
  const stub = async () => new Response(JSON.stringify({ status: 20000 }), { status: 200, headers: { "content-type": "application/json" } })
  const pending = startLoginPage({ open: false, timeoutMs: 60_000, fetcher: stub, onReady: (u) => { url = u } })
  pending.catch(() => {})
  for (let i = 0; i < 150 && !url; i++) await new Promise((r) => setTimeout(r, 20))
  assert.ok(url, "登录页必须就绪")
  const html = await (await fetch(url)).text()
  const nonce = /const PAGE_NONCE = "([^"]+)"/.exec(html)?.[1] || ""
  assert.ok(nonce, "页面必须带一次性 nonce")
  try {
    return await fn(url, nonce)
  } finally {
    try {
      await fetch(url + "api/ticket", { method: "POST", headers: { "content-type": "application/json", "x-page-nonce": nonce }, body: JSON.stringify({ ticket: "test-close" }) })
    } catch {}
    await Promise.race([pending, new Promise((r) => setTimeout(r, 2000))])
  }
}

test("BUG-110: 登录页 POST 体超上限必须 413 拒收，不能无上限累积", async () => {
  await withLoginPage(async (url, nonce) => {
    const r = await fetch(url + "api/ticket", {
      method: "POST",
      headers: { "content-type": "application/json", "x-page-nonce": nonce },
      body: JSON.stringify({ ticket: "A".repeat(20 * 1024) }),
    })
    assert.equal(r.status, 413, "超过 16KB 上限必须 413")
    assert.match((await r.json()).message, /过大/)
  })
})

test("BUG-110: 合法小票据与错误 nonce 的行为不受体积上限影响", async () => {
  await withLoginPage(async (url, nonce) => {
    const ok = await fetch(url + "api/ticket", {
      method: "POST",
      headers: { "content-type": "application/json", "x-page-nonce": nonce },
      body: JSON.stringify({ ticket: "ST-normal-123" }),
    })
    assert.equal(ok.status, 200)
    assert.deepEqual(await ok.json(), { ok: true })
  })
  await withLoginPage(async (url) => {
    const bad = await fetch(url + "api/ticket", {
      method: "POST",
      headers: { "content-type": "application/json", "x-page-nonce": "wrong" },
      body: JSON.stringify({ ticket: "x" }),
    })
    assert.equal(bad.status, 403, "错误 nonce 仍必须 403")
  })
})

// BUG-117：请求体按 Buffer 收齐再解码（多字节 UTF-8 跨 TCP 分块不被截断）；非对象 payload 不泄漏 TypeError。
test("BUG-117: 登录页跨分块 UTF-8 票据完整，null 体回 ok:false 而非裸 TypeError", async () => {
  let url = ""
  const stub = async () => new Response("{}", { status: 200 })
  const pending = startLoginPage({ open: false, timeoutMs: 20_000, fetcher: stub, onReady: (u) => { url = u } })
  for (let i = 0; i < 150 && !url; i++) await new Promise((r) => setTimeout(r, 20))
  assert.ok(url, "登录页必须就绪")
  const base = url.replace(/\/$/, "")
  const port = Number(new URL(base).port)
  const html = await (await fetch(base + "/")).text()
  const nonce = /const PAGE_NONCE = "([^"]+)"/.exec(html)?.[1] || ""
  assert.ok(nonce)

  const post = (path, buf, splitAt) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "POST", headers: {
      "content-type": "application/json", "x-page-nonce": nonce, "content-length": buf.length,
      host: `127.0.0.1:${port}`, origin: base, referer: base + "/",
    } }, (res) => { let d = ""; res.on("data", (c) => { d += c }); res.on("end", () => resolve({ status: res.statusCode, body: d })) })
    req.on("error", reject)
    if (splitAt == null) req.end(buf)
    else { req.write(buf.subarray(0, splitAt)); setTimeout(() => { req.write(buf.subarray(splitAt)); req.end() }, 30) }
  })

  const nullBody = await post("/api/ticket", Buffer.from("null", "utf8"), null)
  assert.equal(nullBody.status, 200)
  assert.deepEqual(JSON.parse(nullBody.body), { ok: false }, "null 体不得泄漏 TypeError")

  const expected = "sta中文测试ABC"
  const buf = Buffer.from(JSON.stringify({ ticket: expected }), "utf8")
  const splitAt = buf.indexOf(Buffer.from("中", "utf8")) + 1
  const split = await post("/api/ticket", buf, splitAt)
  assert.equal(split.status, 200)
  assert.deepEqual(JSON.parse(split.body), { ok: true })
  const settled = await pending
  assert.equal(settled.serviceTicket, expected, "跨分块多字节字符必须完整")
  assert.equal((settled.serviceTicket.match(/\uFFFD/g) || []).length, 0)
})

test("BUG-1: 真实鉴权文案被识别为失效（原版正则只认签名验证失败/need login）", () => {
  assert.equal(isAuthFailure("Bad Parameter: [鉴权失败，缺失utdid]"), true)
  assert.equal(isAuthFailure("签名验证失败"), true)
  assert.equal(isAuthFailure("need login"), true)
  assert.equal(isAuthFailure("登录态已过期"), true)
  // 网络层错误绝不能误判为登录失效
  assert.equal(isAuthFailure("fetch failed: ECONNREFUSED 127.0.0.1:7897"), false)
  assert.equal(isAuthFailure("proxyconnect tcp: dial tcp 127.0.0.1:7897"), false)
  assert.equal(isAuthFailure("The operation was aborted"), false)
})

test("BUG-1: 上游错误 JSON 解析出 401 + signIn=expired", () => {
  const err = parseErrorPayload(JSON.stringify({ errorCode: "10001", errorMsg: "鉴权失败，缺失utdid", success: false }))
  assert.ok(err)
  assert.equal(err.status, 401)
  assert.equal(err.signIn, "expired")
})

test("BUG-1: 非鉴权业务错误不标 expired", () => {
  const err = parseErrorPayload(JSON.stringify({ errorCode: "400", errorMsg: "Bad Parameter: [非法biz]" }))
  assert.ok(err)
  assert.notEqual(err.status, 401)
  assert.equal(err.signIn, undefined)
})

test("BUG-2: wgOf 优先使用本机导入的真实 wg 三元组，不被逆向算法覆盖", () => {
  const imported = { serviceTicket: "sta123", userId: "42", nickname: "n", kpsWg: "REAL_KPS", signWg: "REAL_SIGN", vcode: "REAL_VCODE" }
  assert.deepEqual(wgOf(imported), { kpsWg: "REAL_KPS", signWg: "REAL_SIGN", vcode: "REAL_VCODE" })
})

test("BUG-2: 扫码凭据无 wg 时才现算，且三字段齐全", () => {
  const scanned = { serviceTicket: "sta123", userId: "42", nickname: "n" }
  const wg = wgOf(scanned)
  assert.ok(wg.kpsWg && wg.signWg && wg.vcode)
  assert.notEqual(wg.kpsWg, "")
})

test("BUG-4/BUG-77: 无实证时报 inactive（无签到活动），绝不谎报 done 也不误报 captcha", () => {
  const r = evaluateActivity({ current_credits: "1931", gifted_credits: "1931", next_grant_at: 1798848000000 })
  assert.equal(r.outcome, "inactive", "无每日签到活动时应报 inactive，captcha 专指厂商要人机验证")
  assert.equal(r.credit, 0)
  assert.match(r.message, /按月自动发放/)
  assert.equal(r.until, undefined, "inactive 不带冷却，宿主当天稍后重试")
})

test("BUG-4: 流水里有今日入账才报 done（Asia/Shanghai 自然日）", () => {
  const now = Date.parse("2026-12-08T12:00:00+08:00")
  const data = { current_credits: "2000", transactions: [
    { occurredTime: "2026-12-08T09:00:00+08:00", title: "每日登录赠送", pointDelta: 100, entryType: "GRANT" },
  ] }
  assert.equal(todayClaimEvidence(data, now)?.credit, 100)
  const done = evaluateActivity(data, now)
  assert.equal(done.outcome, "done")
  // until 必须是北京时间次日 00:00（UTC 16:00），不是月度发放时间
  assert.equal(done.until % 86_400_000, 16 * 3600_000)
  assert.notEqual(done.until, 1798848000000)
})

test("BUG-4: 昨天的入账不算今天", () => {
  const now = Date.parse("2026-12-08T12:00:00+08:00")
  const data = { transactions: [{ occurredTime: "2026-12-07T09:00:00+08:00", title: "每日登录赠送", pointDelta: 100 }] }
  assert.equal(todayClaimEvidence(data, now), null)
  assert.equal(evaluateActivity(data, now).outcome, "inactive")
})

test("BUG-86: 401 非常规错误体保留 status+signIn（模型目录/chat 握手）", async () => {
  const original = globalThis.fetch
  const cred = { utdId: "u", userId: "1", serviceTicket: "t", kpsWg: "", signWg: "", vcode: "" }
  for (const body of ['{"message":"NEED_LOGIN"}', "denied"]) {
    globalThis.fetch = async () => new Response(body, { status: 401, headers: { "content-type": "application/json" } })
    try {
      await assert.rejects(listModels(cred), (e) => e.status === 401 && e.signIn === "expired")
      await assert.rejects(
        openChatStream(cred, { model: "m", messages: [{ role: "user", content: "hi" }] }),
        (e) => e.status === 401 && e.signIn === "expired",
      )
    } finally {
      globalThis.fetch = original
    }
  }
  assert.match(parseErrorPayload('{"message":"NEED_LOGIN"}')?.message ?? "", /NEED_LOGIN/)
})

test("BUG-85: 布尔陷阱残留清零——bill.todayGifted:true 与流水 pointDelta:true 不编造点数", () => {
  const now = Date.parse("2026-12-11T12:00:00+08:00")
  const b = evaluateActivity({}, now, { todayGifted: true })
  assert.equal(b.outcome, "done")
  assert.equal(b.credit, 0)
  assert.match(b.message, /未报点数/)
  const l = todayClaimEvidence({ transactions: [{ occurredTime: "2026-12-11T08:00:00+08:00", title: "每日登录赠送", pointDelta: true }] }, now)
  assert.equal(l.credit, 0)
  assert.equal(evaluateActivity({ transactions: [{ occurredTime: "2026-12-11T08:00:00+08:00", title: "每日登录赠送", pointDelta: true }] }, now).credit, 0)
  // 数值/数字串仍带真实点数
  assert.equal(evaluateActivity({}, now, { today_gifted: "30" }).credit, 30)
})

test("BUG-79: 布尔已领字段不编造点数——credit=0 且文案说明未报点数", () => {
  const r = evaluateActivity({ today_claimed: true })
  assert.equal(r.outcome, "done")
  assert.equal(r.credit, 0, "布尔 true 只证明已领，不能编造 1 积分")
  assert.match(r.message, /未报点数/)
  const n = evaluateActivity({ today_claimed: 30 })
  assert.equal(n.credit, 30, "数值字段才带真实点数")
})

test("BUG-80: 月度发放/购买入账不是签到实证——不报 done", () => {
  const now = Date.parse("2026-12-11T12:00:00+08:00")
  const monthly = { transactions: [{ occurredTime: "2026-12-11T08:00:00+08:00", title: "月度积分发放", entryType: "GRANT", pointDelta: 2000 }] }
  const purchase = { transactions: [{ occurredTime: "2026-12-11T08:00:00+08:00", title: "购买积分", entryType: "GRANT", pointDelta: 500 }] }
  assert.equal(todayClaimEvidence(monthly, now), null)
  assert.equal(todayClaimEvidence(purchase, now), null)
  assert.equal(evaluateActivity(monthly, now).outcome, "inactive")
  assert.equal(evaluateActivity(purchase, now).outcome, "inactive")
  // 每日赠送语义仍命中
  const daily = { transactions: [{ occurredTime: "2026-12-11T08:00:00+08:00", title: "每日登录赠送", entryType: "GRANT", pointDelta: 30 }] }
  assert.equal(todayClaimEvidence(daily, now)?.credit, 30)
})

test("BUG-78: /1/right/bill todayGifted>0 是当日已发放实证 → done 带真实积分", () => {
  const now = Date.parse("2026-12-11T12:00:00+08:00")
  const r = evaluateActivity({ current_credits: "1806" }, now, { todayGifted: 30, todayConsumed: 5 })
  assert.equal(r.outcome, "done")
  assert.equal(r.credit, 30)
  assert.equal(r.evidence.source, "field:bill.todayGifted")
  assert.equal(r.until % 86_400_000, 16 * 3600_000)
  // bill 缺失/为 0 不产生实证
  assert.equal(evaluateActivity({ current_credits: "1806" }, now, null).outcome, "inactive")
  assert.equal(evaluateActivity({ current_credits: "1806" }, now, { todayGifted: 0 }).outcome, "inactive")
})

test("BUG-78: 会员赠送领取只映射服务端状态，不编造天数", async () => {
  const { claimMemberGift } = await import("../src/harness.mjs")
  const { wsgEncrypt } = await import("../src/wsg.mjs")
  const original = globalThis.fetch
  const respond = (data) => {
    globalThis.fetch = async () => new Response(wsgEncrypt(JSON.stringify({ code: 2000000, data })), { status: 200 })
  }
  try {
    respond({ status: "CLAIMED", days: 7 })
    assert.deepEqual(await claimMemberGift({ utdId: "u", userId: "1", serviceTicket: "t" }), { status: "CLAIMED", days: 7, reason: "" })
    respond({ status: "ALREADY_CLAIMED" })
    assert.equal((await claimMemberGift({ utdId: "u", userId: "1", serviceTicket: "t" })).days, 0)
    respond({ status: "NOT_MEMBER", reason: "NOT_PURCHASED_BEFORE_LAUNCH" })
    const r = await claimMemberGift({ utdId: "u", userId: "1", serviceTicket: "t" })
    assert.equal(r.status, "NOT_MEMBER")
    assert.equal(r.days, 0)
    // 活体实测形态：status=NOT_ELIGIBLE + reason=NOT_MEMBER（体验版非会员）
    respond({ status: "NOT_ELIGIBLE", reason: "NOT_MEMBER" })
    const e = await claimMemberGift({ utdId: "u", userId: "1", serviceTicket: "t" })
    assert.equal(e.status, "NOT_ELIGIBLE")
    assert.equal(e.reason, "NOT_MEMBER")
  } finally {
    globalThis.fetch = original
  }
})

test("BUG-78: claimGiftStatus 把 NOT_ELIGIBLE 映射为不符合条件文案（活体形态）", async () => {
  const { claimGiftStatus } = await import("../src/activity.mjs")
  const { wsgEncrypt } = await import("../src/wsg.mjs")
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(wsgEncrypt(JSON.stringify({ code: 2000000, data: { status: "NOT_ELIGIBLE", reason: "NOT_MEMBER" } })), { status: 200 })
  try {
    const r = await claimGiftStatus(async () => ({ key: JSON.stringify({ utdId: "u", userId: "1", serviceTicket: "t" }) }))
    assert.match(r.message, /不符合领取条件/)
    assert.match(r.message, /NOT_MEMBER/)
  } finally {
    globalThis.fetch = original
  }
})

test("签名文本拼接顺序稳定（x-ai-sign 链路有向量回归）", () => {
  const text = signatureText({ method: "POST", path: "/harness/chat/completions", ut: "u1", bizId: "ai_browser", reqId: "r1", bodyText: "{}" })
  assert.equal(text, "POST:/harness/chat/completions:u1:ai_browser:r1:{}")
  const req = signRequest({ method: "GET", path: "/harness/models", ut: "u1", bizId: "ai_browser", reqId: "r1", timestamp: 1700000000000 })
  assert.equal(req.sign.slice(0, 4), "3714")
  assert.equal(req.timestamp, "1700000000000")
})

test("BUG-5: 非流式回包使用上游真实 usage，不再写死 0", () => {
  const usage = { prompt_tokens: 230, completion_tokens: 1, total_tokens: 231, prompt_tokens_details: { cached_tokens: 0 } }
  const r = jsonCompletion("id", "m", "pong", usage)
  assert.equal(r.usage.prompt_tokens, 230)
  assert.equal(r.usage.completion_tokens, 1)
  assert.equal(r.usage.total_tokens, 231)
  assert.deepEqual(r.usage.prompt_tokens_details, { cached_tokens: 0 })
})

test("BUG-5: usage 缺失时才回退 0", () => {
  const r = jsonCompletion("id", "m", "pong", undefined)
  assert.deepEqual({ p: r.usage.prompt_tokens, c: r.usage.completion_tokens, t: r.usage.total_tokens }, { p: 0, c: 0, t: 0 })
})

test("BUG-5: 流式输出带 usage chunk（choices 为空、带真实 token）", () => {
  const chunk = encodeUsageChunk("id", "m", { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 })
  const payload = JSON.parse(chunk.replace(/^data:\s*/, "").trim())
  assert.deepEqual(payload.choices, [])
  assert.equal(payload.usage.prompt_tokens, 10)
  assert.equal(payload.usage.total_tokens, 12)
})

test("插件导出 checkin 活动钩子", async () => {
  const plugin = await KbotPlugin()
  assert.equal(typeof plugin.auth.checkin, "function")
  const r = await plugin.auth.checkin(async () => ({ key: "" }))
  assert.equal(r.outcome, "inactive")
})

test("BUG-101: 并发领取首个调用方取消不污染第二个（独立重发）", async () => {
  const fake = async (input, init) => {
    if (init?.signal?.aborted) throw new DOMException("This operation was aborted", "AbortError")
    await new Promise((r) => setTimeout(r, 20))
    return new Response(JSON.stringify({ code: 2000000, data: { status: "CLAIMED", days: 30 } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const auth = { key: JSON.stringify({ nickname: "t", userId: "9", utdId: "axT79claim-" + Math.random().toString(36).slice(2), kpsWg: "k", signWg: "s", vcode: "1" }) }
  const getAuth = async () => auth
  const p1 = claimGiftStatus(getAuth, { signal: AbortSignal.abort(), fetcher: fake })
  const p2 = claimGiftStatus(getAuth, { fetcher: fake })
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.cancelled, true)
  assert.match(r2.message, /已领取 AI 会员赠送 30 天/)
})

test("BUG-104: 429 额度耗尽文案必须命中网关 failCredit（余额不足+creditWords），避免指数重试放大", async () => {
  const MODELS = JSON.stringify({ success: true, data: { models: [{ model: "qwen3.8-flash", name: "默认" }] } })
  const AUTH = { key: JSON.stringify({ nickname: "t", userId: "1", utdId: "axT79r104-" + Math.random().toString(36).slice(2), kpsWg: "k", signWg: "s", vcode: "v" }) }
  for (const upstreamMsg of ["quota exceeded for this account", "额度不足", "积分不足", "insufficient credits"]) {
    const orig = globalThis.fetch
    globalThis.fetch = async (input) => {
      const url = String(input?.url ?? input)
      if (url.includes("/harness/models")) return new Response(MODELS, { status: 200, headers: { "content-type": "application/json" } })
      return new Response(JSON.stringify({ error: { message: upstreamMsg } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "5" } })
    }
    try {
      const plugin = await KbotPlugin()
      const loader = await plugin.auth.loader(async () => AUTH)
      const res = await loader.fetch(new Request("http://localhost/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "qwen3.8-flash", messages: [{ role: "user", content: "hi" }] }) }))
      assert.equal(res.status, 429)
      const body = await res.json()
      assert.equal(body.error?.type, "insufficient_quota")
      const msg = body.error?.message ?? ""
      assert.match(msg, /余额不足|欠费|请充值|credits exhausted|insufficient (balance|credit|fund)/, `brokeWords 命中：${upstreamMsg}`)
      assert.match(msg, /余额|欠费|充值|credit|balance/, `creditWords 命中：${upstreamMsg}`)
      assert.ok(msg.includes(upstreamMsg), "上游原文必须保留")
      assert.equal(res.headers.get("retry-after"), "5")
    } finally { globalThis.fetch = orig }
  }
})

test("BUG-105: GET /models 连接层错误有界重试一次；HTTP 错误/超时不重试", async () => {
  const MODELS = JSON.stringify({ success: true, data: { models: [{ model: "m1", name: "默认" }] } })
  const acct = { nickname: "t", userId: "1", utdId: "axT79r105", kpsWg: "k", signWg: "s", vcode: "v" }
  let calls = 0
  const flaky = async () => {
    calls += 1
    if (calls === 1) { const e = new Error("read ECONNRESET"); e.code = "ECONNRESET"; throw e }
    return new Response(MODELS, { status: 200, headers: { "content-type": "application/json" } })
  }
  const rows = await listModels({ ...acct, fetcher: flaky })
  assert.equal(rows.length, 1)
  assert.equal(calls, 2, "连接层错误应重试一次")
  let httpCalls = 0
  const httpFail = async () => { httpCalls += 1; return new Response("denied", { status: 500 }) }
  await assert.rejects(() => listModels({ ...acct, fetcher: httpFail }))
  assert.equal(httpCalls, 1, "HTTP 错误绝不重试")
})

test("BUG-109: 慢速滴流续空闲看门狗时，总时长上限必须收口（流式同口径）", async () => {
  assert.equal(TOTAL_MS, 600_000, "总时长上限常量导出且为 600s")
  const enc = new TextEncoder()
  const frame = (s) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ delta: { content: s }, finish_reason: null }] })}\n\n`
  let timer = null
  const body = new ReadableStream({
    start(c) { let n = 0; timer = setInterval(() => { try { c.enqueue(enc.encode(frame("t" + (n++)))) } catch {} }, 15) },
    cancel() { if (timer) clearInterval(timer) },
  })
  const resp = new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  const t0 = Date.now()
  try {
    // idleMs 远大于滴流间隔 → 空闲看门狗永不触发；只有 totalMs 能收口。
    await assert.rejects(
      () => consumeChatStream(resp, { idleMs: 60_000, totalMs: 180 }),
      (e) => { assert.equal(e.status, 504); assert.match(e.message, /总时长超时/); return true },
    )
    assert.ok(Date.now() - t0 < 3000, "必须在总时长上限附近收口，不能挂死")
  } finally { if (timer) clearInterval(timer) }
})

test("BUG-108: 模型级 token 错误必须 403 kept，不能把整账号标 401 expired", () => {
  const modelLevel = ["model access token invalid for this model", "premium token required for this model", "model token expired", "plan token invalid"]
  for (const msg of modelLevel) {
    assert.equal(isAuthFailure(msg), false, `模型级错误不判鉴权失效：${msg}`)
    const e = parseErrorPayload(JSON.stringify({ errorCode: 400, errorMsg: msg }))
    assert.equal(e.status, 403, `模型级错误用 403：${msg}`)
    assert.equal(e.signIn, "kept", `保留账号：${msg}`)
  }
  for (const msg of ["token expired, please sign in again", "user token invalid, re-login required", "登录态已失效"]) {
    assert.equal(isAuthFailure(msg), true, `真鉴权失效必须识别：${msg}`)
    const e = parseErrorPayload(JSON.stringify({ errorCode: 401, errorMsg: msg }))
    assert.equal(e.status, 401, `401：${msg}`)
    assert.equal(e.signIn, "expired", `标过期：${msg}`)
  }
})

test("BUG-107: 429 Retry-After 数字透传封顶、HTTP-date 换算、非法回退默认", async () => {
  const base = { nickname: "t", userId: "1", kpsWg: "k", signWg: "s", vcode: "v" }
  const cases = [
    ["120", (n) => n === 120],
    ["9999999", (n) => n === 600],
    ["Wed, 21 Oct 2099 07:28:00 GMT", (n) => n > 60 && n <= 600],
    ["abc", (n) => n === 5],
    ["0", (n) => n === 5],
    [null, (n) => n === 5],
  ]
  for (const [raw, check] of cases) {
    const acct = { ...base, utdId: "axT79r107-" + Math.random().toString(36).slice(2) }
    const orig = globalThis.fetch
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: "too many requests" } }), {
      status: 429,
      headers: { "content-type": "application/json", ...(raw === null ? {} : { "retry-after": raw }) },
    })
    try {
      await assert.rejects(() => openChatStream(acct, { model: "m", messages: [{ role: "user", content: "hi" }] }), (e) => {
        assert.ok(check(e.retryAfter), `retry-after=${raw} → ${e.retryAfter}`)
        return true
      })
    } finally { globalThis.fetch = orig }
  }
})

test("BUG-106: usage 卡片带 user/balance（契约 §3.2 扩展字段）", async () => {
  const AUTH = { key: JSON.stringify({ nickname: "昵称甲", userId: "1", utdId: "axT79r106-" + Math.random().toString(36).slice(2), kpsWg: "k", signWg: "s", vcode: "v" }) }
  const orig = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/1/right/credit/usage")) {
      return new Response(JSON.stringify({ code: 2000000, data: { current_credits: 123, five_hours: { used: 10, limit: 540, remaining: 530, reset_at: Date.now() + 3600e3 } } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response("{}", { status: 404 })
  }
  try {
    const plugin = await KbotPlugin()
    const u = await plugin.auth.usage(async () => AUTH)
    assert.equal(u.user, "昵称甲")
    assert.equal(u.balance, 123)
    assert.ok(u.windows.length >= 1)
  } finally { globalThis.fetch = orig }
})

test("BUG-103: insufficient 必须搭配额度语义，权限/存储不足不误标 insufficient_quota", () => {
  for (const msg of ["余额不足", "积分不足", "额度不足", "次数不足", "insufficient credits", "insufficient quota", "quota exceeded", "out of balance", "Not enough tokens"]) {
    assert.equal(isInsufficient(msg), true, `应识别为额度不足：${msg}`)
  }
  for (const msg of ["insufficient permissions", "insufficient storage space", "权限不足，请联系管理员", "insufficient data for rendering"]) {
    assert.equal(isInsufficient(msg), false, `不应误标额度不足：${msg}`)
  }
  const err = parseErrorPayload(JSON.stringify({ error: { message: "insufficient permissions for this model" } }))
  assert.notEqual(err?.insufficient, true)
})

test("BUG-100: 肯定句含'登录态'不误判鉴权失败；真实失效文案仍 401 expired", () => {
  for (const text of ["登录态正常", "登录态有效，欢迎回来", "保持登录态即可继续使用"]) {
    assert.equal(isAuthFailure(text), false, `肯定句不得判鉴权失败：${text}`)
    const err = parseErrorPayload(JSON.stringify({ message: text }))
    assert.notEqual(err?.status, 401, `肯定句不得标 401：${text}`)
    assert.notEqual(err?.signIn, "expired", `肯定句不得标 expired：${text}`)
  }
  for (const text of ["登录态已失效", "登录态过期，请重新登录", "登录态无效", "NEED_LOGIN", "签名验证失败", "缺失utdid", "token has expired", "未登录"]) {
    const err = parseErrorPayload(JSON.stringify({ message: text }))
    assert.equal(err?.status, 401, `真实失效必须 401：${text}`)
    assert.equal(err?.signIn, "expired")
  }
})

test("BUG-97: 非流式透传上游 finish_reason（length 不被改写成 stop）", async () => {
  const SSE = [
    'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"partial"}}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":5,"completion_tokens":10,"total_tokens":15}}',
    'data: [DONE]',
    '',
  ].join("\n\n")
  const fake = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/harness/models")) return new Response("{}", { status: 500 })
    if (url.includes("/harness/chat/completions")) return new Response(SSE, { status: 200, headers: { "content-type": "text/event-stream" } })
    return new Response("{}", { status: 404 })
  }
  const plugin = await KbotPlugin(undefined, { fetch: fake })
  const auth = { key: JSON.stringify({ nickname: "t", userId: "9", utdId: "axT79fr-" + Math.random().toString(36).slice(2), kpsWg: "k", signWg: "s", vcode: "1" }) }
  const loader = await plugin.auth.loader(async () => auth)
  const req = new Request("http://local/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "qwen3.8-flash", messages: [{ role: "user", content: "hi" }], stream: false }) })
  const res = await loader.fetch(req)
  const json = await res.json()
  assert.equal(json.choices[0].finish_reason, "length")
  // 单元层：缺省仍 stop；有工具调用且上游 stop/缺失才推断 tool_calls。
  assert.equal(jsonCompletion("id", "m", "x", undefined).choices[0].finish_reason, "stop")
  // BUG #113：此前这里断言 length 被改写成 tool_calls（把截断的工具调用当完整结果），已按统一规则更正。
  assert.equal(jsonCompletion("id", "m", "", undefined, [{ id: "t", type: "function", function: { name: "f", arguments: "{}" } }], undefined, "length").choices[0].finish_reason, "length")
  assert.equal(jsonCompletion("id", "m", "", undefined, [{ id: "t", type: "function", function: { name: "f", arguments: "{}" } }], undefined, "stop").choices[0].finish_reason, "tool_calls")
})

test("BUG-95: 200 + 非 SSE content-type + body stall，openChatStream 按 5s 超时而非挂死", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const stall = () => new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "application/json" } })
  const account = { utdId: "axT79nonSSE", userId: "1", kpsWg: "k", signWg: "s", vcode: "1", fetcher: async () => stall() }
  let result = "pending"
  openChatStream(account, { model: "m", messages: [{ role: "user", content: "hi" }] })
    .then(() => { result = "resolved" }, (e) => { result = e.status })
  await new Promise((r) => setImmediate(r))
  t.mock.timers.tick(5_000)
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  // 超时后错误体按空串处理，走 502「上游返回非 SSE」分支。
  assert.equal(result, 502, `应拒绝而不是挂起：${result}`)
})

test("BUG-94: next_grant_at 秒级 epoch 归一到毫秒，发放日期不再显示 1970", () => {
  const sec = 1767312000 // 2026-01-02 00:00 UTC
  const r = evaluateActivity({ next_grant_at: sec }, Date.now(), null)
  assert.equal(r.outcome, "inactive")
  assert.ok(!r.message.includes("1970"), `秒级 epoch 被当毫秒：${r.message}`)
  assert.ok(r.message.includes("2026/1/2"), `应显示真实发放日期：${r.message}`)
  const ms = evaluateActivity({ next_grant_at: sec * 1000 }, Date.now(), null)
  assert.ok(ms.message.includes("2026/1/2"), "毫秒级输入行为不变")
})

test("BUG-93: headers 200 后 body 永久 stall，四路 meta 读取按 META_MS 超时 504 而非挂死", async (t) => {
  // 用 mock timers 快进 20s，避免真等；stall 流永不 close，修复前 text() 永久挂起。
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const stall = () => new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "application/json" } })
  const account = { utdId: "axT79stall", userId: "1", kpsWg: "k", signWg: "s", vcode: "1", fetcher: async () => stall() }
  const results = []
  const track = (p) => p.then(() => results.push("resolved"), (e) => results.push(e.status))
  track(readUsage(account))
  track(listModels(account))
  track(readDailyBill(account))
  track(claimMemberGift(account))
  // 先让四路微任务走到 body 读取并挂上超时定时器，再快进。
  await new Promise((r) => setImmediate(r))
  t.mock.timers.tick(20_000)
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(results, [504, 504, 504, 504], "四路都必须超时拒绝而不是永久挂起")
})
