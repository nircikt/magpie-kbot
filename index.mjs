import { readFileSync } from "node:fs"
import { readAccount } from "./src/account.mjs"
import { chat, consumeChatStream, isAuthFailure, listModels, openChatStream, readUsage, TOTAL_MS } from "./src/harness.mjs"
import { checkinStatus, claimGiftStatus } from "./src/activity.mjs"
import { encodeChunk, encodeDone, encodeUsageChunk, errorResponse, jsonCompletion, newCompletionId, resolveFinishReason, sseHeaders } from "./src/protocol.mjs"
import { basicInfoByTicket, newUtdId } from "./src/uop.mjs"
import { wsgEncrypt } from "./src/wsg.mjs"

const MANIFEST = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
const PROVIDER = Object.keys(MANIFEST.magpie.providers)[0]
const META = MANIFEST.magpie.providers[PROVIDER]
const SDK = "@ai-sdk/openai-compatible"
const BASE = META.api
const LOGIN_URL = `${META.website.replace(/\/+$/, "")}/work`
const FIRST_LINE = META.systemPrompt?.firstLine ?? ""

const FALLBACK_MODELS = Object.freeze([
  // 价目表（cost）、思考档（reasoningEffortList）、上下文上限都是 2026-12-24 实测
  // `/harness/models` 的厂商原值：兜底只作展示，live 目录一拿到就整行覆盖（契约 §P4.1）。
  // 思考档必须补齐——否则 live 失败时 7 个兜底模型全变「无思考档」，客户端选择器凭空少一档。
  { model: "qwen3.8-flash", name: "Qwen3.8-Flash", contextWindow: 1000000, maxTokens: 128000, deepThinking: true, reasoningEffortList: [{ value: "low" }, { value: "medium" }, { value: "xhigh" }], cost: { input: 0.8, output: 2.7, cachedInput: 0.1 } },
  { model: "qwen3.8-max", name: "Qwen3.8-Max", contextWindow: 1000000, maxTokens: 128000, deepThinking: true, reasoningEffortList: [{ value: "low" }, { value: "medium" }, { value: "xhigh" }], cost: { input: 12, output: 36, cachedInput: 2.4 } },
  { model: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", contextWindow: 1000000, maxTokens: 384000, deepThinking: true, reasoningEffortList: [{ value: "high" }, { value: "max" }], cost: { input: 12, output: 24, cachedInput: 1 } },
  { model: "deepseek-v4.1-flash-1017", name: "DeepSeek-v4.1-flash", contextWindow: 1000000, maxTokens: 384000, deepThinking: true, reasoningEffortList: [{ value: "low" }, { value: "high" }, { value: "max" }], cost: { input: 12, output: 24, cachedInput: 1 } },
  { model: "glm-5.3", name: "glm-5.3", contextWindow: 1048576, maxTokens: 131072, deepThinking: true, reasoningEffortList: [{ value: "low" }, { value: "high" }, { value: "max" }], cost: { input: 8, output: 28, cachedInput: 2 } },
  { model: "kimi-k2.7-code", name: "kimi-k2.7-code", contextWindow: 229376, maxTokens: 16384, deepThinking: true, reasoningEffortList: [], cost: { input: 6.5, output: 27, cachedInput: 1.3 } },
  { model: "MiniMax-M2.5", name: "MiniMax-M2.5", contextWindow: 196608, maxTokens: 32768, deepThinking: true, reasoningEffortList: [], cost: { input: 2.1, output: 8.4, cachedInput: 0.42 } },
])

function pinFirstLine(text, firstLine) {
  const value = String(text ?? "")
  if (value.startsWith(firstLine)) return value
  const breakAt = value.indexOf("\n")
  const rest = breakAt < 0 ? "" : value.slice(breakAt).replace(/^(?:[ \t]*\n)+/, "")
  return rest === "" ? firstLine : `${firstLine}\n\n${rest}`
}

function withOfficialFirstLine(messages) {
  if (!FIRST_LINE || !Array.isArray(messages)) return messages
  let changed = false
  const next = messages.map((message) => {
    if (message?.role !== "system" && message?.role !== "developer") return message
    if (typeof message.content !== "string") return message
    const pinned = pinFirstLine(message.content, FIRST_LINE)
    if (pinned === message.content) return message
    changed = true
    return { ...message, content: pinned }
  })
  if (!changed && !messages.some((message) => message?.role === "system" || message?.role === "developer")) {
    return [{ role: "system", content: FIRST_LINE }, ...messages]
  }
  return changed ? next : messages
}

function credentialOf(auth, fetcher) {
  try {
    const parsed = JSON.parse(String(auth?.key || auth?.access || "{}"))
    if (!parsed.utdId) return null
    // BUG #82：传输随实例——凭据携带本工厂注入的 fetcher，harness 按账号取用，跨实例不串扰。
    if (typeof fetcher === "function") parsed.fetcher = fetcher
    // BUG #102：扫码登录的 utdId 是 completeLogin 现造的新设备标识（wsgEncrypt(newUtdId())），
    // 本机导入的是浏览器存储的原始 utdid——两者是不同设备身份，缓存键天然不同、各存一份是正确行为。
    // 旧注释声称"缓存键要归一避免两份缓存"既未实现也不成立，已纠正（归一反而会串设备）。
    return parsed
  } catch { return null }
}

function authKey(account) {
  return JSON.stringify({
    nickname: account.nickname,
    userId: account.userId,
    utdId: account.utdId,
    kpsWg: account.kpsWg,
    signWg: account.signWg,
    vcode: account.vcode,
    serviceTicket: account.serviceTicket,
    userDataDir: account.userDataDir,
  })
}

// 五类布尔必须写全：只写 {text:true} 等于厂商未表态，宿主会回退 models.dev 投票（技能 §5）。
const TEXT_ONLY = Object.freeze({ text: true, image: false, audio: false, video: false, pdf: false })
// 契约 §P1.2 ⑦：模型表是兜底数据时必须带这个 Symbol，宿主据此重试而不是当权威缓存。
const FELL_BACK = Symbol.for("magpie.fellBack")

function fellBack(map) {
  Object.defineProperty(map, FELL_BACK, { value: true, enumerable: false, configurable: true })
  return map
}

/** 兜底目录行数组带标记：FALLBACK_MODELS 是冻结对象，只能复制一份再打标。 */
function fellBackRows(rows) {
  const copy = [...rows]
  Object.defineProperty(copy, FELL_BACK, { value: true, enumerable: false, configurable: true })
  return copy
}

/**
 * 倍率（契约 §P4.2 模型字段）：magpie 只认 `rate` 这个**字符串**字段
 * （`"x0.5"` → GUI 显示 `0.5×`）。`rate: 0` 的语义是「没给倍率」——
 * 既不是免费，也不能拿 0 冒充（省略才是诚实的未知）。
 *
 * 来源优先级（2026-12-24 实测 `/harness/models` 7 行）：
 *   ① 厂商自己的倍率槽位 `coefficient`（实测当前 7 行全是空串）；
 *   ② 价目表 `cost.input`（元/百万输入 tokens）。本机同机对照证明这就是这些
 *      聚合站的「倍率」口径：GLM-5.3 = 8、Kimi-K2.7-Code = 6.5、Qwen3.8-Max = 12，
 *      与 loomy / xiaoyiwork 两家插件报给 magpie 的 `rate` 数值逐条一致；
 *   ③ 两者都没有 → 不写 `rate`（诚实未知，绝不填 0）。
 */
const rateText = (n) => {
  const value = Math.round(n * 100) / 100
  return `x${Number.isInteger(value) ? value.toFixed(1) : value}`
}

/** `"0.5"` / `"x0.5"` / `"0.5x"` / `"0.5倍"` / `0.5` → `"x0.5"`；0、空、非法一律 undefined。 */
function rateValue(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? rateText(raw) : undefined
  const text = String(raw ?? "").trim()
  if (!text) return undefined
  const matched = text.match(/^[x×]?\s*(\d+(?:\.\d+)?)\s*(?:[x×]|倍)?$/i)
  if (!matched) return undefined
  const value = Number(matched[1])
  return Number.isFinite(value) && value > 0 ? rateText(value) : undefined
}

function rateOf(item) {
  const quoted = rateValue(item?.coefficient)
  if (quoted) return quoted
  // 价目表缺失时的 toNum 守卫与 #114 同口径：null/空串是「没报」，不是 0。
  const price = toNum(item?.cost?.input)
  return Number.isFinite(price) && price > 0 ? rateText(price) : undefined
}

/**
 * 模型选择器可见标签（契约 §P4.2：`tag` ≤16 字符纯文本）。
 * 只搬厂商自己写的促销文案（`discountLabel` 优先，其次 `tag`），不自己造句。
 */
function tagOf(item) {
  for (const raw of [item?.discountLabel, item?.tag]) {
    const text = String(raw ?? "").replace(/\s+/g, " ").trim()
    if (text) return text.slice(0, 16)
  }
  return undefined
}

/**
 * `free` = 「不消耗本订阅的额度或积分」（契约 §P4.2），会被宿主的 Free first 路由优先派发，
 * 所以**只能从厂商自己的文字判**，绝不从 `rate` 反推（battle-tested：rate=0 的 51 条里只有 13 条真 free）。
 * 本渠道目前全是积分制模型，厂商没写「免费」就一律 false。
 */
function freeOf(item) {
  const text = [item?.discountLabel, item?.tag, item?.name].map((value) => String(value ?? "")).join(" ")
  return /免费/.test(text)
}

function modelRows(models) {
  const seen = new Set()
  const rows = []
  for (const item of models) {
    if (seen.has(item.model)) continue
    seen.add(item.model)
    const id = item.model
    const name = item.name === "默认" ? `${id}（默认）` : item.name || id
    const efforts = Array.isArray(item.reasoningEffortList)
      ? [...new Set(item.reasoningEffortList.map((effort) => String(effort?.value ?? "").trim()).filter(Boolean))]
      : []
    const rate = rateOf(item)
    const tag = tagOf(item)
    rows.push({
      id,
      name,
      api: { id, url: BASE, npm: SDK },
      status: "active",
      // 契约 §P4.2：provider.models 动态行读顶层 toolcall，config 静态行读顶层 tool_call。
      // 两种拼写都写，避免宿主按位置读取时把工具能力静默关掉（capabilities.toolcall 是兜底，不能只靠它）。
      toolcall: true,
      tool_call: true,
      // 视觉必须声明 false：上游据实测拒绝 OpenAI 形态的 content 数组（"您没有上传图片"），
      // 官方客户端的图片走独立上传流程，本通道拿不到。声明 true 会让宿主放行图片然后被静默吞掉。
      modalities: { input: ["text"], output: ["text"] },
      capabilities: {
        // 上游 enable_thinking=true 实测会吐 delta.reasoning_content 与 reasoning_tokens。
        reasoning: item.deepThinking === true || efforts.length > 0,
        // 上游实测支持 tools 并回 tool_calls 帧，声明为 true 才不会被宿主静默关掉工具。
        toolcall: true,
        attachment: false,
        input: { ...TEXT_ONLY },
        output: { ...TEXT_ONLY },
      },
      // 默认消耗订阅积分额度；只有厂商明写「免费」才进免费档（见 freeOf）。
      free: freeOf(item),
      // 倍率/促销标签：没有就不写键（`rate: 0` 会被宿主当「没给」，写 0 等于撒谎）。
      ...(rate ? { rate } : {}),
      ...(tag ? { tag } : {}),
      ...(efforts.length ? { variants: Object.fromEntries(efforts.map((effort) => [effort, {}])) } : {}),
      ...(item.contextWindow || item.maxTokens
        ? { limit: { ...(item.contextWindow ? { context: item.contextWindow } : {}), ...(item.maxTokens ? { output: item.maxTokens } : {}) } }
        : {}),
      ...(item.cost
        ? { cost: { input: Number(item.cost.input) || 0, output: Number(item.cost.output) || 0, cache: { read: Number(item.cost.cachedInput) || 0, write: 0 } } }
        : {}),
    })
  }
  return rows
}

function modelMap(models) {
  return Object.fromEntries(modelRows(models).map((row) => [row.id, row]))
}

// BUG #104（契约 §P3.3 / battle-tested A3）：网关按错误体文案分类 429——
// creditWords（余额|欠费|充值|credit|balance）+ brokeWords（余额不足|欠费|请充值|credits exhausted|insufficient balance/credit/fund）
// 同时命中才判 failCredit 立即透传；否则 failRate 指数重试 again=1000/2000/4000 放大成 30–50s 挂死。
// 「额度不足/积分不足/quota exceeded」等真实耗尽文案不在命中集，必须补进网关命中词（保留上游原文）。
function insufficientMessage(message) {
  return `账号余额不足（积分/额度已耗尽）：${message}`
}

// BUG #114：厂商字段一律走 toNum——null/空串是「没报」，不是 0。
// 裸 Number(null)=0 会伪造出「额度已用尽 100%／剩余 0」窗口、balance:0 和 resetsAt:0（1970），
// 契约 §P4.3 明令未知就省略（0 会被宿主当已耗尽）。quotaWindows 回退分支与 usage 的 balance 共用这一条。
const toNum = (v) => (v == null || v === "" ? undefined : Number(v))

// BUG #119（契约 §P4.3 的 <1e11 秒级判定，与 activity.mjs 的 #94 同一口径）：
// 厂商 epoch 可能是秒。resetsAt 必须是毫秒——直接透传秒值会让卡片把重置时间显示成 1970。
// evaluateActivity 早已归一，quotaWindows 的三窗口与总额回退两条路径此前都漏了。
const epochMs = (v) => {
  const n = toNum(v)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return n < 1e11 ? n * 1000 : n
}

function quotaWindows(data) {
  const windows = []
  // 三个窗口上游都给了 used/remaining/limit/reset_at（实测），原样上报，不要自己重算：
  // used 是厂商权威值，remaining_percentage 只有两位小数，反算会失真。
  for (const [key, label] of [["five_hours", "5 小时"], ["week", "7 天"], ["month", "月"]]) {
    const window = data?.[key]
    if (!window || window.available === false) continue
    const limit = toNum(window.limit)
    const used = toNum(window.used)
    const remaining = toNum(window.remaining)
    const resetAt = epochMs(window.reset_at)
    if (!Number.isFinite(used) && !Number.isFinite(remaining)) continue
    const row = {
      name: `${label}额度`,
      ...(Number.isFinite(used) ? { amount: used } : {}),
      ...(Number.isFinite(limit) ? { limit } : {}),
      // 契约 §P4.3：厂商报了 used 必须原样给；没报就省略让宿主转 null，绝不填 0（0=已用尽）。
      ...(Number.isFinite(used) && Number.isFinite(limit) && limit > 0
        ? { used: Math.round((used / limit) * 10000) / 100 }
        : {}),
      ...(Number.isFinite(resetAt) ? { resetsAt: resetAt } : {}),
      unit: "额度",
      display: Number.isFinite(remaining)
        ? `剩余 ${remaining}${Number.isFinite(limit) ? ` / ${limit.toLocaleString("zh-CN")}` : ""}`
        : Number.isFinite(used) ? `已用 ${used}` : "未知",
    }
    windows.push(row)
  }
  // 没有窗口数据时才退回总额推算，仍遵守「不填 0」铁律。
  if (!windows.length) {
    const total = toNum(data?.monthly_credits)
    const remaining = toNum(data?.current_credits)
    if (Number.isFinite(total) && total > 0 && Number.isFinite(remaining)) {
      const used = Math.max(0, total - remaining)
      const grantAt = epochMs(data?.next_grant_at)
      windows.push({
        name: "额度",
        amount: used,
        limit: total,
        used: Math.round((used / total) * 10000) / 100,
        unit: "额度",
        display: `剩余 ${remaining} / ${total.toLocaleString("zh-CN")}`,
        ...(Number.isFinite(grantAt) ? { resetsAt: grantAt } : {}),
      })
    }
  }
  return windows
}

function planFromUsage(data) {
  const trialPlan = META.subscription?.plans?.[0] || ""
  if (!data?.member_name) return trialPlan
  return data.member_type === "NORMAL" ? trialPlan : data.member_name
}

async function planOf(account, fetcher) {
  try {
    return planFromUsage(await readUsage(typeof fetcher === "function" ? { ...account, fetcher } : account))
  } catch {
    return META.subscription?.plans?.[0] || ""
  }
}

async function completeLogin(serviceTicket, kind, fetcher) {
  const utdid = newUtdId()
  const info = await basicInfoByTicket({ ticket: serviceTicket, utdid, fetcher })
  const account = {
    nickname: info.nickname,
    userId: info.uid,
    utdId: wsgEncrypt(utdid),
    serviceTicket: info.serviceTicket || serviceTicket,
    kpsWg: "",
    signWg: "",
    vcode: "",
  }
  // BUG #3 / 铁律 5：凭据必须落在顶层 key，落库形状为 {type:"api", key}，
  // 否则 GUI 密钥卡片不显示「移除」入口；type:"success" 必须最后写，防 recordOf 覆盖。
  return {
    key: authKey(account),
    refresh: "",
    expires: 0,
    accountId: account.nickname || account.userId,
    uid: account.userId,
    metadata: { kind, nickname: account.nickname, plan: await planOf(account, fetcher) },
    type: "success",
  }
}

function failedLogin(error) {
  return { type: "failed", error: String(error?.message || error) }
}

export async function KbotPlugin(_input, options) {
  // 契约铁律 3：宿主注入的 options.fetch 优先（测试/自定义传输都靠它）。
  // BUG #82：只在本实例闭包内持有，不再 configureFetch 全局覆盖（多实例串扰）。
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : undefined
  // 动态目录缓存：成功 10 分钟、失败 30 秒、并发请求合并（技能 D 项要求）。
  // 模型目录缓存挂到 globalThis：网关与 GUI 是两个插件实例，实例级缓存会让两边各拉一次（BUG #64）。
  // 键是账号身份（utdId/userId），跨实例共享安全。
  const sharedModels = globalThis[Symbol.for("magpie.kbot.models")] ??= { cache: new Map(), inflight: new Map() }
  const modelCache = sharedModels.cache
  const inflight = sharedModels.inflight
  const MODELS_TTL = 10 * 60_000
  const MODELS_FAIL_TTL = 30_000
  // BUG #89：额度缓存/并发合并也必须进程级共享（同 #64 模型缓存）——GUI 与网关是两个实例，
  // 实例级缓存会让两边各打一次额度接口，放大上游限流/429 风险。键含账号身份，跨实例共享安全。
  const sharedUsage = globalThis[Symbol.for("magpie.kbot.usage")] ??= { cache: new Map(), inflight: new Map() }
  const usageCache = sharedUsage.cache
  const usageInflight = sharedUsage.inflight
  const USAGE_TTL = 60_000
  const USAGE_FAIL_TTL = 5_000
  // 卡片按钮（契约：usage.actions 声明 + auth.action 执行；magpie.cardActions=true 才显示）。
  const CARD_ACTIONS = [{
    id: "claim-gift",
    label: "领取会员赠送",
    confirm: "领取 AI 会员活动赠送（一次性活动，已领过服务端会提示）",
  }]
  const modelsFor = async (account, force = false) => {
    // 缓存键必须含账号身份：本机导入的不同账号共享同一设备 utdId，只按 utdId 缓存会串号（BUG #65）。
    const cacheKey = `${account.utdId || ""}#${account.userId || ""}`
    const hit = modelCache.get(cacheKey)
    if (!force && hit && Date.now() - hit.at < hit.ttl) return hit.rows
    if (!force && inflight.has(cacheKey)) return inflight.get(cacheKey)
    const task = (async () => {
      try {
        const rows = await listModels(account)
        // 上游返回空目录等同失败：不能把内置兜底当权威实时结果缓存 10 分钟（契约 §P4.1）。
        if (!rows.length) {
          const value = fellBackRows(FALLBACK_MODELS)
          modelCache.set(cacheKey, { at: Date.now(), rows: value, ttl: MODELS_FAIL_TTL, [FELL_BACK]: true })
          return value
        }
        modelCache.set(cacheKey, { at: Date.now(), rows, ttl: MODELS_TTL })
        return rows
      } catch {
        // 失败短 TTL：不至于每个请求都打上游，也不会长期卡在兜底目录。
        // 复用旧好数据时也要把 fellBack 标记落到返回数组上，否则 provider.models 读不到标记、宿主当权威。
        const reuse = hit?.rows && !hit?.[FELL_BACK]
        const value = reuse ? fellBackRows(hit.rows) : fellBackRows(FALLBACK_MODELS)
        modelCache.set(cacheKey, { at: Date.now(), rows: value, ttl: MODELS_FAIL_TTL, [FELL_BACK]: true })
        return value
      } finally {
        inflight.delete(cacheKey)
      }
    })()
    inflight.set(cacheKey, task)
    return task
  }

  return {
    config(cfg) {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: META.name,
        npm: SDK,
        api: BASE,
        models: modelMap(FALLBACK_MODELS),
      }
    },

    auth: {
      provider: PROVIDER,
      icon: META.icon,
      maxConcurrency: META.maxConcurrency,
      methods: [
        {
          type: "oauth",
          label: "浏览器登录",
          async authorize() {
            return {
              url: LOGIN_URL,
              opened: true,
              method: "auto",
              instructions: "会打开一个登录页，可用夸克 App 扫码，或用手机号加短信验证码登录。",
              async callback() {
                try {
                  const { startLoginPage } = await import("./src/login-page.mjs")
                  const result = await startLoginPage({ open: true, fetcher: fetchImpl })
                  return await completeLogin(result.serviceTicket, "quark-web", fetchImpl)
                } catch (error) {
                  return failedLogin(error)
                }
              },
            }
          },
        },
        {
          type: "api",
          label: "从本机导入",
          placeholder: "读取本机已登录的账号",
          prompts: [{ type: "text", key: "note", message: "账号备注（可选）", placeholder: "例如：我的夸克" }],
          async authorize(inputs) {
            try {
              const account = readAccount()
              // 契约 §P1.2 ②：authorize 必须秒回，网络等待放 callback/usage。
              // 套餐名不在这里拉（planOf 会打额度接口，慢时把登录 UI 阻塞到超时），由 usage() 补。
              return {
                key: authKey(account),
                accountId: String(inputs?.note || "").trim() || account.nickname,
                uid: account.userId,
                metadata: { kind: "quark-account", nickname: account.nickname },
                type: "success",
              }
            } catch (error) {
              return { type: "failed", error: String(error?.message || error) }
            }
          },
        },
      ],

      async refresh(auth) {
        const credential = credentialOf(auth, fetchImpl)
        if (!credential) return undefined
        if (!credential.userDataDir) return undefined
        try {
          // 写回时升级为 key 并清掉旧 access（铁律 5：老账号可读 access，但刷新必须归一）。
          return { key: authKey(readAccount(credential.userDataDir)), access: null }
        } catch {
          return undefined
        }
      },

      async loader(getAuth) {
        // BUG #91：宿主取账号抛错不能让 loader 直接崩——按未登录给真实 401（checkin/action 早已守卫）。
        let auth = null
        try { auth = await getAuth() } catch { auth = null }
        const credential = credentialOf(auth, fetchImpl)
        if (!credential) {
          // 未登录必须给真实 401，而不是空 loader 让宿主把请求发到上游 404。
          return {
            baseURL: BASE,
            apiKey: "no-auth",
            headers: {},
            async fetch() {
              return errorResponse("未登录：请在插件里登录，或从本机导入已登录账号", 401, { signIn: "expired" })
            },
          }
        }
        return {
          baseURL: BASE,
          apiKey: "no-auth",
          headers: {},
          async fetch(input, init) {
            // BUG #118：fetch(input, init) 的契约是 init 覆盖合并到 input 上。
            // 原先按「input 已是 Request 就直接用」短路，把 init 整个丢掉：宿主/SDK 用
            // (Request, {signal}) 传取消信号时实测仍打上游并计费（200/upstream=1，期望 499/0），
            // init 的 body/headers 覆盖也被忽略。
            // 统一走 new Request(input, init)，与全局 fetch 同语义；构造失败给 400 而非抛给宿主。
            let request
            try {
              request = new Request(input, init)
            } catch (error) {
              return errorResponse(`请求无法构造：${error?.message || error}`, 400)
            }
            // 客户端早已断开：任何路由都不再打上游（含目录发现），直接 499。
            if (request.signal?.aborted) return errorResponse("客户端已取消", 499)
            const url = new URL(request.url)
            // 有些 SDK 会先探 /models 做能力发现：给一份 OpenAI 形状的目录，别让它 404 后判定渠道不可用。
            if (/\/models$/.test(url.pathname)) {
              const list = await modelsFor(credential)
              return new Response(JSON.stringify({
                object: "list",
                data: list.map((item) => ({ id: item.model, object: "model", owned_by: "quark", created: 0 })),
              }), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } })
            }
            if (!/\/chat\/completions$/.test(url.pathname)) {
              return new Response(JSON.stringify({ error: { message: "只支持 chat/completions 与 models" } }), {
                status: 404,
                headers: { "content-type": "application/json; charset=utf-8" },
              })
            }
            let body
            try { body = await request.json() } catch { return errorResponse("请求体不是 JSON", 400) }
            // BUG #116：JSON null/字符串/数字/布尔/数组都能解析成功，但随后 body.model 会崩
            // （null 取属性 TypeError，#70 同类；activity.mjs 早已守卫，loader 漏了）。
            // 畸形请求体在边界就给 400，零 chat 上游调用，不把 TypeError 抛给宿主。
            if (!body || typeof body !== "object" || Array.isArray(body)) return errorResponse("请求体必须是 JSON 对象", 400)
            const models = await modelsFor(credential)
            // BUG #87：未知模型必须 404 model_not_found，绝不静默替换成目录第一个模型——
            // 拼错模型名的用户会拿到另一个模型的回答且毫无提示。
            if (!body.model) return errorResponse("缺少 model 字段", 400)
            const requested = models.find((item) => item.model === body.model) || models.find((item) => item.name === body.model)
            if (!requested) {
              return errorResponse(`模型不存在：${body.model}。可用模型：${models.map((item) => item.model).join("、")}`, 404, { type: "model_not_found" })
            }
            const completionId = newCompletionId()
            // BUG #88：content 数组里的非文本部分（图片/音频等）本通道不支持，必须 400 明示，
            // 不能静默丢图后让模型在缺失输入的情况下作答（声明 image=false 只挡宿主，挡不住直连客户端）。
            // BUG #112：messages 必须是「非空数组 + 每项为带 role 字符串的对象」。
            // 原先 `?? []` 后直接 .some/.map：字符串/数字 → TypeError 崩 loader（宿主见 500 而非 400）；
            // null 项 → 读 role 崩；缺失/空数组 → 静默把空 messages 打上游，白花一次计费请求。
            const rawMessages = body.messages
            if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
              return errorResponse("messages 必须是非空数组", 400)
            }
            if (rawMessages.some((message) => !message || typeof message !== "object" || Array.isArray(message) || typeof message.role !== "string" || !message.role)) {
              return errorResponse("messages 每一项必须是带 role 字符串的对象", 400)
            }
            if (rawMessages.some((message) => Array.isArray(message.content) && message.content.some((part) => part?.type !== "text"))) {
              return errorResponse("本通道仅支持文本输入：检测到非文本 content 部分（图片/音频等），请改用文本描述后重试", 400)
            }
            // tool 消息的 content 允许为空；带 tool_calls 的 assistant 消息同理，不能按 content 过滤掉。
            const messages = withOfficialFirstLine(rawMessages.map((message) => {
              const role = message.role === "developer" ? "system" : message.role
              const content = typeof message.content === "string"
                ? message.content
                : Array.isArray(message.content)
                  ? message.content.map((part) => part?.text ?? "").join("")
                  : ""
              const out = { role, content }
              if (message.tool_call_id) out.tool_call_id = message.tool_call_id
              if (Array.isArray(message.tool_calls) && message.tool_calls.length) out.tool_calls = message.tool_calls
              if (typeof message.name === "string" && message.name) out.name = message.name
              return out
            }).filter((message) => message.content || message.tool_calls || message.role === "tool"))
            // BUG #112：过滤后为空同样不得打上游（例如只发一条 content 为空的 user 消息）。
            if (!messages.length) {
              return errorResponse("messages 过滤后为空：没有可用的文本内容或工具调用", 400)
            }

            // 透传生成参数与工具声明：上游实测完整支持 tools/tool_choice（回 tool_calls 帧）。
            const extra = {}
            const maxTokens = body.max_tokens || body.max_completion_tokens
            if (maxTokens) extra.max_completion_tokens = maxTokens
            if (Array.isArray(body.tools) && body.tools.length) extra.tools = body.tools
            if (body.tool_choice !== undefined) extra.tool_choice = body.tool_choice
            if (body.parallel_tool_calls !== undefined) extra.parallel_tool_calls = body.parallel_tool_calls
            for (const key of ["temperature", "top_p", "presence_penalty", "frequency_penalty", "stop", "seed", "response_format"]) {
              if (body[key] !== undefined) extra[key] = body[key]
            }
            // 思维链：上游只认 enable_thinking，reasoning_effort/thinking 实测无效。
            // 默认开关对齐官方客户端（目录里 isDefault 的档位是 max），显式关闭信号优先。
            const reasoningCapable = requested.deepThinking === true || (requested.reasoningEffortList?.length ?? 0) > 0
            const thinkingOff = body.enable_thinking === false
              || body.reasoning_effort === "none"
              || body.thinking?.type === "disabled"
              || body.reasoning === false
            if (reasoningCapable) extra.enable_thinking = !thinkingOff

            // OpenAI 语义：stream 缺省或 false = 非流式，只有显式 true 才走 SSE。
            if (body.stream !== true) {
              // 非流式也要跟着宿主取消：客户端断开后中止上游读取，不等 600s 总时长兜底。
              // signal 可能进来时就已 aborted（客户端早已断开），只挂监听会永远不触发（BUG #66）。
              const abortController = new AbortController()
              if (request.signal?.aborted) abortController.abort()
              else if (request.signal) request.signal.addEventListener("abort", () => abortController.abort(), { once: true })
              // 已取消直接短路：不依赖 fetch 实现是否 honoring signal，保证零上游调用。
              if (abortController.signal.aborted) return errorResponse("客户端已取消", 499)
              try {
                const { usage, toolCalls, text, reasoning, finishReason } = await chat(credential, {
                  model: requested.model,
                  messages,
                  extra,
                  onDelta: () => {},
                  signal: abortController.signal,
                })
                // 客户端已断开：按 499 报取消，不把半截正文当成功、也不把取消当上游故障。
                if (abortController.signal.aborted) return errorResponse("客户端已取消", 499)
                return new Response(JSON.stringify(jsonCompletion(completionId, body.model || requested.model, text, usage, toolCalls, reasoning, finishReason)), {
                  status: 200,
                  headers: { "content-type": "application/json; charset=utf-8" },
                })
              } catch (error) {
                if (abortController.signal.aborted) return errorResponse("客户端已取消", 499)
                return errorResponse(error?.insufficient ? insufficientMessage(error?.message || error) : (error?.message || error), error?.status || 502, {
                  signIn: error?.signIn,
                  retryAfter: error?.retryAfter,
                  type: error?.insufficient ? "insufficient_quota" : undefined,
                })
              }
            }

            const encoder = new TextEncoder()
            const abortController = new AbortController()
            if (request.signal?.aborted) abortController.abort()
            else if (request.signal) request.signal.addEventListener("abort", () => abortController.abort(), { once: true })
            if (abortController.signal.aborted) return errorResponse("客户端已取消", 499)
            const modelId = body.model || requested.model

            // 两阶段：先确认上游握手成功。鉴权/签名/业务错误在返回 200 之前以真实状态码抛出，
            // 不再把「上游错误」伪装成 assistant 正文让宿主误判成功（根因 BUG-1）。
            let upstream
            try {
              upstream = await openChatStream(credential, {
                model: requested.model,
                messages,
                signal: abortController.signal,
                extra,
              })
            } catch (error) {
              if (abortController.signal.aborted) return errorResponse("客户端已取消", 499)
              return errorResponse(error?.insufficient ? insufficientMessage(error?.message || error) : (error?.message || error), error?.status || 502, {
                signIn: error?.signIn,
                retryAfter: error?.retryAfter,
                type: error?.insufficient ? "insufficient_quota" : undefined,
              })
            }

            // 宿主/客户端断开后（cancel）不能再 enqueue/close，否则抛 ERR_INVALID_STATE 变成未捕获异常。
            let closed = false
            const stream = new ReadableStream({
              async start(controller) {
                const push = (value) => {
                  if (closed) return
                  try {
                    controller.enqueue(encoder.encode(value))
                  } catch {
                    closed = true
                  }
                }
                try {
                  push(encodeChunk(completionId, modelId, { delta: { role: "assistant" } }))
                  // onFrame 原样透传上游 delta：tool_calls / reasoning 帧不再被丢弃。
                  const { usage, finishReason, toolCalls } = await consumeChatStream(upstream, {
                    signal: abortController.signal,
                    // BUG #109：流式也要总时长上限——上游每 <60s 滴一帧会一直续空闲看门狗，
                    // 没有硬上限就永不收口（battle-tested L14）。与非流式 chat() 同口径 600s。
                    totalMs: TOTAL_MS,
                    onFrame: (delta) => push(encodeChunk(completionId, modelId, { delta })),
                  })
                  // BUG #113：与非流式同一条规则——上游 length/content_filter 不得被 tool_calls 覆盖，
                  // 上游 stop/缺失且有工具调用时才推断 tool_calls（此前流式恒发 stop，两条路径不一致）。
                  push(encodeChunk(completionId, modelId, { finishReason: resolveFinishReason(finishReason, Boolean(toolCalls?.length)) }))
                  // 透传上游真实 token 用量，宿主/账本不再记为 0。
                  if (usage) push(encodeUsageChunk(completionId, modelId, usage))
                  push(encodeDone())
                } catch (error) {
                  // 流已开始，无法改状态码；用 SSE 错误帧明确告知，而不是伪装成正文。
                  const notice = `[上游错误] ${error?.insufficient ? insufficientMessage(String(error?.message || error)) : String(error?.message || error)}`
                  push(`data: ${JSON.stringify({ error: { message: notice, type: "upstream_error" } })}\n\n`)
                  push(encodeDone())
                } finally {
                  if (!closed) {
                    closed = true
                    try { controller.close() } catch {}
                  }
                }
              },
              cancel() {
                closed = true
                abortController.abort()
              },
            })
            return new Response(stream, { status: 200, headers: sseHeaders() })
          },
        }
      },

      async usage(getAuth, _provider, { signal } = {}) {
        // BUG #91：getAuth 抛错按契约返回对象（error/windows/signIn），不把异常抛给宿主卡片。
        let auth
        try { auth = await getAuth() } catch {
          return { error: "账号读取失败，请稍后重试", windows: [], signIn: "kept", actions: CARD_ACTIONS }
        }
        const credential = credentialOf(auth, fetchImpl)
        if (!credential) return { error: "未登录", windows: [], signIn: "expired" }
        // 额度读取按账号身份缓存：成功 60s、失败 5s（契约 §P4.3），并合并并发请求。
        // 路由/卡片会频繁读额度，不缓存等于每次都打上游。键含 userId，防同设备多账号串缓存。
        const cacheKey = `${credential.utdId || ""}#${credential.userId || ""}`
        const hit = usageCache.get(cacheKey)
        if (hit && Date.now() - hit.at < hit.ttl) return hit.value
        if (usageInflight.has(cacheKey)) {
          try {
            return await usageInflight.get(cacheKey)
          } catch (error) {
            // 首个调用方取消会污染共享任务：本调用方没被取消就重新发起独立请求（BUG #69）。
            if (signal?.aborted) throw error
          }
        }
        const task = (async () => {
          try {
            const data = await readUsage(credential, { signal })
            // BUG #106（契约 §3.2 usage 字段全集）：user/balance 是卡片扩展字段——
            // 昵称与当前积分原样上报，厂商没报就省略（绝不填 0，0 会被当已耗尽）。
            const balance = toNum(data?.current_credits)
            const value = {
              windows: quotaWindows(data), plan: planFromUsage(data), actions: CARD_ACTIONS,
              ...(credential.nickname ? { user: credential.nickname } : {}),
              ...(Number.isFinite(balance) ? { balance } : {}),
            }
            usageCache.set(cacheKey, { at: Date.now(), value, ttl: USAGE_TTL })
            return value
          } catch (error) {
            // 宿主取消不是上游失败：不写失败缓存，直接把取消抛回去。
            if (signal?.aborted) throw error
            // 读不到额度 ≠ 账号坏：只有真实鉴权失败才标 expired，其余保留账号（技能 P4.3）。
            // HTTP 401 本身就是鉴权失败，哪怕响应体不是可识别文案（BUG #75）。
            const expired = isAuthFailure(error?.message) || error?.status === 401
            // 失败时保留上一次的窗口值，避免卡片在抖动时闪成空白（契约 §P4.3 失败短缓存）。
            const value = {
              error: String(error?.message || error),
              windows: hit?.value?.windows ?? [],
              ...(hit?.value?.plan ? { plan: hit.value.plan } : {}),
              ...(hit?.value?.user ? { user: hit.value.user } : {}),
              ...(Number.isFinite(hit?.value?.balance) ? { balance: hit.value.balance } : {}),
              signIn: expired ? "expired" : "kept",
              actions: CARD_ACTIONS,
            }
            usageCache.set(cacheKey, { at: Date.now(), value, ttl: USAGE_FAIL_TTL })
            return value
          } finally {
            usageInflight.delete(cacheKey)
          }
        })()
        usageInflight.set(cacheKey, task)
        return task
      },

      // 积分活动（签到）：只报服务端实证，查不到就如实报无活动，不虚报。
      // 返回契约形状 {outcome,...}（§P1.2 ⑥），字段名写错会被宿主统一改写成 failed。
      async checkin(getAuth) {
        return checkinStatus(getAuth, { fetcher: fetchImpl })
      },

      // 卡片按钮（usage.actions 声明）：领取 AI 会员赠送。一次性活动，服务端幂等。
      async action(getAuth, _provider, { id, signal } = {}) {
        if (id === "claim-gift") return claimGiftStatus(getAuth, { signal, fetcher: fetchImpl })
        return { message: `未知操作：${id}` }
      },
    },

    provider: {
      id: PROVIDER,
      async models(_provider, { auth } = {}) {
        const credential = credentialOf(auth, fetchImpl)
        if (!credential) return fellBack(modelMap(FALLBACK_MODELS))
        const rows = await modelsFor(credential)
        const map = modelMap(rows)
        // 失败兜底时必须打标记，否则宿主把兜底目录当权威、不再重试（契约 §P1.2 ⑦）。
        return rows?.[FELL_BACK] ? fellBack(map) : map
      },
    },

    "chat.headers": async () => {},

    // 纯函数视图（测试/自检用）：不挂任何 tool / MCP 能力。
    _internal: { modelRows, modelMap, rateOf, rateValue, tagOf, FALLBACK_MODELS },
  }
}
