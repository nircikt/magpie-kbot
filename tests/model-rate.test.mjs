import assert from "node:assert/strict"
import test from "node:test"
import { KbotPlugin } from "../index.mjs"

const FELL = Symbol.for("magpie.fellBack")

/** 每次用独立 utdId，避免命中进程级模型目录缓存（跨实例共享，见 #64）。 */
const freshAuth = () => ({ key: JSON.stringify({ utdId: `rate-${Math.random().toString(36).slice(2)}`, userId: "u-rate", nickname: "rate" }) })

const catalog = (rows) => JSON.stringify({ success: true, data: { models: rows } })

/** 只桩模型目录，其余一律 404。 */
async function withCatalog(rows, fn) {
  const orig = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/harness/models")) return new Response(catalog(rows), { status: 200 })
    return new Response("{}", { status: 404 })
  }
  try {
    return await fn()
  } finally {
    globalThis.fetch = orig
  }
}

test("倍率：厂商 coefficient 优先，解析多种写法", async () => {
  const { rateValue } = (await KbotPlugin())._internal
  assert.equal(rateValue("0.5"), "x0.5")
  assert.equal(rateValue("x2"), "x2.0")
  assert.equal(rateValue("3.5x"), "x3.5")
  assert.equal(rateValue("2倍"), "x2.0")
  assert.equal(rateValue(0.8), "x0.8")
  assert.equal(rateValue(3), "x3.0")
  // 0 / 空 / 非法 = 「没给倍率」，必须是 undefined（写 0 会被宿主当没给，写 1 是伪造）
  for (const bad of ["", "  ", "0", 0, "abc", null, undefined, {}]) {
    assert.equal(rateValue(bad), undefined, `${JSON.stringify(bad)} 不能产出倍率`)
  }
})

test("倍率：没有 coefficient 时用价目表 cost.input（与 loomy / xiaoyiwork 同口径）", async () => {
  const { rateOf } = (await KbotPlugin())._internal
  assert.equal(rateOf({ coefficient: "", cost: { input: 8 } }), "x8.0", "GLM-5.3 实测同机三家都报 8")
  assert.equal(rateOf({ coefficient: "", cost: { input: 6.5 } }), "x6.5", "Kimi-K2.7-Code 实测 6.5")
  assert.equal(rateOf({ coefficient: "", cost: { input: 12 } }), "x12.0", "Qwen3.8-Max 实测 12")
  // coefficient 有值时优先于价目表
  assert.equal(rateOf({ coefficient: "0.5", cost: { input: 12 } }), "x0.5")
  // 两条都没有证据 → undefined，绝不填 0
  assert.equal(rateOf({}), undefined)
  assert.equal(rateOf({ cost: null }), undefined)
  assert.equal(rateOf({ cost: { input: null } }), undefined)
  assert.equal(rateOf({ cost: { input: "" } }), undefined)
})

test("倍率：目录行带 rate 字符串，free 不因倍率被改写", async () => {
  await withCatalog([
    { model: "m-coef", name: "M Coef", coefficient: "1.5", cost: { input: 12, output: 36, cachedInput: 2.4 }, contextWindow: 1000, maxTokens: 100 },
    { model: "m-cost", name: "M Cost", coefficient: "", cost: { input: 0.8, output: 2.7, cachedInput: 0.1 }, contextWindow: 2000, maxTokens: 200 },
    { model: "m-none", name: "M None", coefficient: "", contextWindow: 3000, maxTokens: 300 },
  ], async () => {
    const plugin = await KbotPlugin()
    const map = await plugin.provider.models({}, { auth: freshAuth() })
    assert.equal(map["m-coef"].rate, "x1.5", "coefficient 优先")
    assert.equal(map["m-cost"].rate, "x0.8", "无 coefficient 时取价目表")
    assert.equal("rate" in map["m-none"], false, "没有证据时不能写 rate 键（写 0 等于撒谎）")
    for (const row of Object.values(map)) {
      assert.equal(typeof row.rate === "undefined" || typeof row.rate === "string", true, "rate 必须是字符串")
      assert.equal(row.free, false, "消耗订阅积分 → 不是免费档")
    }
    assert.equal(map[FELL], undefined, "真实目录不打 fellBack")
  })
})

test("倍率：兜底目录同样带 rate（live 失败时 GUI 不空白）", async () => {
  const plugin = await KbotPlugin()
  const map = await plugin.provider.models({}, { auth: null })
  const rows = Object.values(map)
  assert.equal(rows.length, 7)
  for (const row of rows) {
    assert.match(String(row.rate ?? ""), /^x\d/, `${row.id} 兜底行必须有倍率`)
    assert.equal(map[FELL], true, "兜底必须打 fellBack")
  }
  assert.equal(map["glm-5.3"].rate, "x8.0")
  assert.equal(map["qwen3.8-flash"].rate, "x0.8")
})

test("兜底目录保留思考档与上下文（live 失败时能力面不缩水）", async () => {
  const plugin = await KbotPlugin()
  const map = await plugin.provider.models({}, { auth: null })
  assert.deepEqual(Object.keys(map["glm-5.3"].variants), ["low", "high", "max"], "GLM-5.3 实测三档")
  assert.deepEqual(Object.keys(map["qwen3.8-max"].variants), ["low", "medium", "xhigh"], "Qwen3.8-Max 实测三档")
  assert.deepEqual(Object.keys(map["deepseek-v4-pro"].variants), ["high", "max"])
  assert.equal(map["glm-5.3"].capabilities.reasoning, true, "deepThinking 必须带进兜底")
  assert.equal("variants" in map["MiniMax-M2.5"], false, "厂商没给档位就不写 variants（不编造）")
  assert.equal(map["glm-5.3"].limit.context, 1048576)
  assert.equal(map["kimi-k2.7-code"].limit.output, 16384)
})

test("促销标签：只搬厂商文案，≤16 字符，不自己造句", async () => {
  const { tagOf } = (await KbotPlugin())._internal
  assert.equal(tagOf({ discountLabel: "限时8折", tag: "其他" }), "限时8折", "discountLabel 优先")
  assert.equal(tagOf({ discountLabel: "", tag: "新" }), "新")
  assert.equal(tagOf({ discountLabel: "   ", tag: "" }), undefined)
  assert.equal(tagOf({}), undefined)
  assert.equal(tagOf({ discountLabel: "一".repeat(40) }).length, 16, "必须截断到 16 字符")
  assert.equal(tagOf({ discountLabel: "多\n行\t标语" }), "多 行 标语", "换行/制表折成单空格")
})

test("促销标签进目录行", async () => {
  await withCatalog([
    { model: "m-promo", name: "M Promo", discountLabel: "限时5折", cost: { input: 4 }, contextWindow: 1000, maxTokens: 100 },
  ], async () => {
    const plugin = await KbotPlugin()
    const map = await plugin.provider.models({}, { auth: freshAuth() })
    assert.equal(map["m-promo"].tag, "限时5折")
    assert.equal(map["m-promo"].rate, "x4.0")
  })
})

test("free 只认厂商自己写的「免费」，不从 rate 反推", async () => {
  await withCatalog([
    { model: "m-free", name: "M Free", discountLabel: "限时免费", cost: { input: 4 }, contextWindow: 1000, maxTokens: 100 },
    { model: "m-paid", name: "M Paid", cost: { input: 4 }, contextWindow: 1000, maxTokens: 100 },
    { model: "m-zero", name: "M Zero", cost: { input: 0 }, contextWindow: 1000, maxTokens: 100 },
  ], async () => {
    const plugin = await KbotPlugin()
    const map = await plugin.provider.models({}, { auth: freshAuth() })
    assert.equal(map["m-free"].free, true, "厂商明写「免费」才可进免费档")
    assert.equal(map["m-paid"].free, false)
    assert.equal(map["m-zero"].free, false, "rate / 价目表为 0 ≠ 免费")
    assert.equal("rate" in map["m-zero"], false, "价目表为 0 时不写 rate")
  })
})

test("rateWas：折扣文案能唯一解出时才写原价倍率", async () => {
  const { rateWasOf, discountFactor } = (await KbotPlugin())._internal
  // 8 折：现价倍率 8 → 原价 10
  assert.equal(discountFactor("限时8折"), 0.8)
  assert.equal(rateWasOf({ discountLabel: "限时8折" }, "x8.0"), "x10.0")
  assert.equal(discountFactor("8.5折"), 0.85)
  assert.equal(discountFactor("30% off"), 0.7)
  assert.equal(discountFactor("立减30%"), 0.7)
  // 有歧义的一律不猜：裸百分比可能是「折扣率」也可能是「百分比折扣」
  assert.equal(discountFactor("省30%"), undefined)
  assert.equal(discountFactor("特价"), undefined)
  assert.equal(rateWasOf({}, "x8.0"), undefined, "没有促销文案就不写 rateWas")
  assert.equal(rateWasOf({ discountLabel: "限时8折" }, undefined), undefined, "没有现价倍率就没有原价倍率")
})

test("显式 0 倍：限免模型写 x0.0 并进免费档；价目表 0 仍不算", async () => {
  const { rateOf, freeOf } = (await KbotPlugin())._internal
  assert.equal(rateOf({ coefficient: 0 }), "x0.0")
  assert.equal(rateOf({ coefficient: "0" }), "x0.0")
  assert.equal(rateOf({ coefficient: "0.0" }), "x0.0")
  assert.equal(freeOf({ coefficient: 0 }, "x0.0"), true, "显式 0 倍 = 不吃积分")
  // 价目表 0 只代表「没报价」
  assert.equal(rateOf({ coefficient: "", cost: { input: 0 } }), undefined)
  assert.equal(freeOf({ cost: { input: 0 } }, undefined), false, "没报价 ≠ 免费")
  // 空串/null 是「没给」，不是 0 倍
  assert.equal(rateOf({ coefficient: "" }), undefined)
  assert.equal(rateOf({ coefficient: null }), undefined)
})

test("目录行同时带 rate 与 rateWas（打折时两个数都看得到）", async () => {
  await withCatalog([
    { model: "m-promo", name: "M Promo", discountLabel: "限时8折", cost: { input: 8, output: 28 }, contextWindow: 1000, maxTokens: 100 },
  ], async () => {
    const plugin = await KbotPlugin()
    const map = await plugin.provider.models({}, { auth: freshAuth() })
    assert.equal(map["m-promo"].rate, "x8.0")
    assert.equal(map["m-promo"].rateWas, "x10.0")
    assert.equal(map["m-promo"].tag, "限时8折")
  })
})

test("rate 不依赖 cost：厂商给了 coefficient 就算价目表缺失也有倍率（防宿主用模型库覆盖 cost）", async () => {
  await withCatalog([
    { model: "m-coef-only", name: "M Coef Only", coefficient: "2", contextWindow: 1000, maxTokens: 100 },
  ], async () => {
    const plugin = await KbotPlugin()
    const map = await plugin.provider.models({}, { auth: freshAuth() })
    assert.equal(map["m-coef-only"].rate, "x2.0", "倍率必须来自插件自己的证据链，而不是被宿主按模型 id 套用的目录")
    assert.equal("cost" in map["m-coef-only"], false, "厂商没给价目表就不写 cost")
  })
})
