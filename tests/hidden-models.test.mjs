import assert from "node:assert/strict"
import test from "node:test"
import { KbotPlugin } from "../index.mjs"

const CATALOG = JSON.stringify({
  success: true,
  data: { models: [{ model: "qwen3.8-flash", name: "默认", show: true, cost: { input: 0.8, output: 2.7 }, contextWindow: 1000, maxTokens: 100 }] },
})

function stubCatalog(rows = null) {
  const original = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/harness/models")) {
      return new Response(rows ? JSON.stringify({ success: true, data: { models: rows } }) : CATALOG, { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response("{}", { status: 404 })
  }
  return () => { globalThis.fetch = original }
}

const auth = () => ({ key: JSON.stringify({ utdId: `hidden-${Math.random().toString(36).slice(2)}`, userId: "u-hidden", nickname: "h", serviceTicket: "", kpsWg: "k", signWg: "s", vcode: "v" }) })

test("隐藏模型：目录里没有的三条会补位（服务端已确认存在）", async () => {
  const restore = stubCatalog()
  try {
    const plugin = await KbotPlugin()
    const map = await plugin.provider.models({}, { auth: auth() })
    const ids = Object.keys(map)
    assert.ok(ids.includes("qwen3.8-flash"), "目录模型必须在")
    for (const id of ["qwen3.7-plus", "qwen3.7-max", "deepseek-v4-flash-0731"]) {
      assert.ok(ids.includes(id), `隐藏模型 ${id} 应补位`)
    }
    assert.equal(ids.length, 4)
  } finally { restore() }
})

test("隐藏模型：目录已经列出时不重复，且以目录字段为准", async () => {
  const restore = stubCatalog([
    { model: "qwen3.7-plus", name: "目录名", show: true, cost: { input: 1, output: 2 }, contextWindow: 123, maxTokens: 45 },
  ])
  try {
    const plugin = await KbotPlugin()
    const map = await plugin.provider.models({}, { auth: auth() })
    assert.equal(Object.keys(map).filter((id) => id === "qwen3.7-plus").length, 1, "不能出现两条同名模型")
    assert.equal(map["qwen3.7-plus"].limit.context, 123, "目录字段优先于隐藏补位")
    assert.equal(map["qwen3.7-plus"].rate, "x1.0", "倍率来自目录价目表")
  } finally { restore() }
})

test("隐藏模型：开关关掉就完全回到厂商目录", async () => {
  const restore = stubCatalog()
  try {
    const plugin = await KbotPlugin({}, { hiddenModels: false })
    const map = await plugin.provider.models({}, { auth: auth() })
    assert.deepEqual(Object.keys(map), ["qwen3.8-flash"])
  } finally { restore() }
})

test("隐藏模型：不为它编造价目表/倍率（没有证据就不写）", async () => {
  const restore = stubCatalog()
  try {
    const plugin = await KbotPlugin()
    const map = await plugin.provider.models({}, { auth: auth() })
    for (const id of ["qwen3.7-plus", "qwen3.7-max", "deepseek-v4-flash-0731"]) {
      assert.equal("cost" in map[id], false, `${id} 没有价目表证据，不能写 cost`)
      assert.equal("rate" in map[id], false, `${id} 没有倍率证据，不能写 rate`)
    }
    assert.equal(plugin._internal.HIDDEN_MODELS.length, 3)
  } finally { restore() }
})

test("隐藏模型：上游空目录仍按失败处理（不能被补位伪装成成功）", async () => {
  const restore = stubCatalog([])
  try {
    const plugin = await KbotPlugin()
    const map = await plugin.provider.models({}, { auth: auth() })
    // 空目录 → 兜底目录（7 条，带 fellBack），而不是只剩 3 条隐藏模型
    assert.equal(Object.keys(map).length, 7)
  } finally { restore() }
})