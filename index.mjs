import { readFileSync } from "node:fs"
import { readAccount } from "./src/account.mjs"
import { isAuthFailure, listModels, readUsage } from "./src/harness.mjs"
import { checkinStatus, claimGiftStatus } from "./src/activity.mjs"
import { defaultAdmissionLimit, DEFAULT_LIMIT, createAdmission } from "./src/admission.mjs"
import { createLoader } from "./src/loader.mjs"
import { errorResponse } from "./src/protocol.mjs"
import { discountFactor, explicitZero, freeOf, rateOf, rateValue, rateWasOf, tagOf } from "./src/rate.mjs"
import { noteRates, lastRates } from "./src/rate-watch.mjs"
import { planFromUsage, quotaWindows } from "./src/quota.mjs"
import { usageFailureValue, usageValue } from "./src/usage-card.mjs"
import { clampInt } from "./src/util.mjs"
import { basicInfoByTicket, newUtdId } from "./src/uop.mjs"
import { wsgEncrypt } from "./src/wsg.mjs"

const MANIFEST = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
const PROVIDER = Object.keys(MANIFEST.magpie.providers)[0]
const META = MANIFEST.magpie.providers[PROVIDER]
const SDK = "@ai-sdk/openai-compatible"
const BASE = META.api
const LOGIN_URL = `${META.website.replace(/\/+$/, "")}/work`
const FIRST_LINE = META.systemPrompt?.firstLine ?? ""

/**
 * 兜底目录：价目表（cost）、思考档（reasoningEffortList）、上下文上限都是 2026-12-24 实测
 * `/harness/models` 的厂商原值，`name` 与 live 同一套规则（厂商名「默认」→ `<id>（默认）`），
 * 否则 live 抖动时选择器里的模型名会来回跳。
 * 兜底只作展示，live 目录一拿到就整行覆盖（契约 §P4.1），并始终带 `fellBack` 标记让宿主重试。
 */
const FALLBACK_MODELS = Object.freeze([
  { model: "qwen3.8-flash", name: "默认", contextWindow: 1000000, maxTokens: 128000, deepThinking: true, reasoningEffortList: [{ value: "low" }, { value: "medium" }, { value: "xhigh" }], cost: { input: 0.8, output: 2.7, cachedInput: 0.1 } },
  { model: "qwen3.8-max", name: "Qwen3.8-Max", contextWindow: 1000000, maxTokens: 128000, deepThinking: true, reasoningEffortList: [{ value: "low" }, { value: "medium" }, { value: "xhigh" }], cost: { input: 12, output: 36, cachedInput: 2.4 } },
  { model: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", contextWindow: 1000000, maxTokens: 384000, deepThinking: true, reasoningEffortList: [{ value: "high" }, { value: "max" }], cost: { input: 12, output: 24, cachedInput: 1 } },
  { model: "deepseek-v4.1-flash-1017", name: "DeepSeek-v4.1-flash", contextWindow: 1000000, maxTokens: 384000, deepThinking: true, reasoningEffortList: [{ value: "low" }, { value: "high" }, { value: "max" }], cost: { input: 12, output: 24, cachedInput: 1 } },
  { model: "glm-5.3", name: "glm-5.3", contextWindow: 1048576, maxTokens: 131072, deepThinking: true, reasoningEffortList: [{ value: "low" }, { value: "high" }, { value: "max" }], cost: { input: 8, output: 28, cachedInput: 2 } },
  { model: "kimi-k2.7-code", name: "kimi-k2.7-code", contextWindow: 229376, maxTokens: 16384, deepThinking: true, reasoningEffortList: [], cost: { input: 6.5, output: 27, cachedInput: 1.3 } },
  { model: "MiniMax-M2.5", name: "MiniMax-M2.5", contextWindow: 196608, maxTokens: 32768, deepThinking: true, reasoningEffortList: [], cost: { input: 2.1, output: 8.4, cachedInput: 0.42 } },
])

/**
 * 隐藏模型（2026-12-24 逆向实证，证据见 kb-re2/FINDINGS.md 与 round10-enum.json）：
 * 目录 `/harness/models` 只列 7 个，但上游 llm 路由对这三条 id 返回的**不是** `llm model not found`，
 * 而是与已知模型完全一致的应答——说明服务端存在、只是不在目录里。
 *
 * 这里只登记「服务端确认存在」的三条，字段只写确定的部分（名称/上下文/思考档来自同族模型的公开口径，
 * 价目表未知就**不写** cost，倍率也就不会凭空出现）。目录里已经有同名条目时以目录为准。
 * 想完全关掉这份叠加：`magpie.options.hiddenModels !== false`（把开关关掉即可）。
 */
const HIDDEN_MODELS = Object.freeze([
  { model: "qwen3.7-plus", name: "Qwen 3.7 Plus", contextWindow: 1000000, maxTokens: 64000, deepThinking: true },
  { model: "qwen3.7-max", name: "Qwen 3.7 Max", contextWindow: 1000000, maxTokens: 64000, deepThinking: true },
  { model: "deepseek-v4-flash-0731", name: "DeepSeek-V4-Flash", contextWindow: 1050000, maxTokens: 384000, deepThinking: true },
])

/** 目录 + 隐藏模型合并：目录优先，隐藏模型只在目录缺席时补位，且绝不影响 fellBack 标记。 */
function mergeHiddenModels(rows, enabled = true) {
  if (!enabled || !Array.isArray(rows)) return rows
  // 空目录是「上游失败」的信号（走 fellBack + 短 TTL），此时补位会把失败伪装成成功，必须原样放行。
  if (!rows.length) return rows
  const seen = new Set(rows.map((row) => row?.model).filter(Boolean))
  const extra = HIDDEN_MODELS.filter((row) => !seen.has(row.model))
  if (!extra.length) return rows
  // 复用原数组的 fellBack 标记：补位不等于「目录失败」，不能凭空让宿主重试。
  const merged = [...rows, ...extra.map((row) => ({ ...row, show: true }))]
  if (rows[FELL_BACK]) Object.defineProperty(merged, FELL_BACK, { value: true, enumerable: false, configurable: true })
  return merged
}

function credentialOf(auth, fetcher) {
  try {
    const parsed = JSON.parse(String(auth?.key || auth?.access || "{}"))
    if (!parsed.utdId) return null
    // BUG #82：传输随实例——凭据携带本工厂注入的 fetcher，harness 按账号取用，跨实例不串扰。
    if (typeof fetcher === "function") parsed.fetcher = fetcher
    // BUG #102：扫码登录的 utdId 是 completeLogin 现造的新设备标识，本机导入的是浏览器原始 utdid，
    // 两者是不同设备身份，缓存键天然不同、各存一份是正确行为（归一反而会串设备）。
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
    const rateWas = rateWasOf(item, rate)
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
      // 只有厂商自己声明「免费」或显式 0 倍才进免费档（见 rate.mjs freeOf）。
      free: freeOf(item, rate),
      // 倍率/原价倍率/促销标签：没有就不写键（`rate: 0` 是「没给」，写 0 等于撒谎）。
      ...(rate ? { rate } : {}),
      ...(rateWas ? { rateWas } : {}),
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

async function planOf(account, fetcher) {
  try {
    return planFromUsage(await readUsage(typeof fetcher === "function" ? { ...account, fetcher } : account), META.subscription?.plans?.[0] || "")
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

export async function KbotPlugin(input, options) {
  // 契约铁律 3：宿主注入的 options.fetch 优先（测试/自定义传输都靠它）。
  // BUG #82：只在本实例闭包内持有，不再 configureFetch 全局覆盖（多实例串扰）。
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : undefined
  // 动态目录缓存：成功 10 分钟、失败 30 秒、并发请求合并（技能 D 项要求）。
  // 模型目录缓存挂到 globalThis：网关与 GUI 是两个插件实例，实例级缓存会让两边各拉一次（BUG #64）。
  const sharedModels = globalThis[Symbol.for("magpie.kbot.models")] ??= { cache: new Map(), inflight: new Map() }
  const modelCache = sharedModels.cache
  const inflight = sharedModels.inflight
  const MODELS_TTL = 10 * 60_000
  const MODELS_FAIL_TTL = 30_000
  // SDK 能力发现（GET /models）的预算：目录本来 50–150ms 就能拿到（实测），
  // 但冷启动撞上游抖动时不该把客户端的探测卡住，超预算就先回兜底、后台继续拉。
  const PROBE_MS = 2_000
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
  // 账号级并发闸门：体验版额度窗口很小（5h 540 / 周 1200 / 月 2000），
  // 宿主放的 16 并发会自己撞自己，上游 429 又被网关指数重试放大成 30–50s 挂死。
  const admissionOptions = options?.admission && typeof options.admission === "object" ? options.admission : {}
  const admissionLimit = clampInt(
    admissionOptions.limit ?? (typeof options?.admission === "number" ? options.admission : defaultAdmissionLimit(META.maxConcurrency)),
    1, 32, DEFAULT_LIMIT,
  )
  const admission = createAdmission({ limit: admissionLimit, waitMs: admissionOptions.waitMs })
  // 隐藏模型叠加默认开启（服务端已确认存在），想回到「只显示厂商目录」就关掉这个开关。
  const hiddenModelsEnabled = options?.hiddenModels !== false
  // 倍率变化只写日志，不改返回值（宿主目录缓存我们动不了，能让用户看见的是日志与自检）。
  const logRateChanges = (cacheKey, changes) => {
    if (!changes.length) return
    const summary = changes
      .map(({ id, from, to }) => `${id}: ${from ?? "未给"} → ${to ?? "未给"}`)
      .join("；")
    try {
      input?.client?.app?.log?.({ level: "info", message: `模型倍率变化：${summary}` })
    } catch {}
    sharedRateChanges.set(cacheKey, { at: Date.now(), changes })
  }
  const sharedRateChanges = globalThis[Symbol.for("magpie.kbot.rateChanges")] ??= new Map()

  const modelsFor = async (account, force = false) => {
    // 缓存键必须含账号身份：本机导入的不同账号共享同一设备 utdId，只按 utdId 缓存会串号（BUG #65）。
    const cacheKey = `${account.utdId || ""}#${account.userId || ""}`
    const hit = modelCache.get(cacheKey)
    if (!force && hit && Date.now() - hit.at < hit.ttl) return hit.rows
    if (!force && inflight.has(cacheKey)) return inflight.get(cacheKey)
    const task = (async () => {
      try {
        const rows = mergeHiddenModels(await listModels(account), hiddenModelsEnabled)
        // 上游返回空目录等同失败：不能把内置兜底当权威实时结果缓存 10 分钟（契约 §P4.1）。
        if (!rows.length) {
          const value = fellBackRows(FALLBACK_MODELS)
          modelCache.set(cacheKey, { at: Date.now(), rows: value, ttl: MODELS_FAIL_TTL, [FELL_BACK]: true })
          return value
        }
        modelCache.set(cacheKey, { at: Date.now(), rows, ttl: MODELS_TTL })
        logRateChanges(cacheKey, noteRates(cacheKey, rows))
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
        const accountKey = `${credential.utdId || ""}#${credential.userId || ""}`
        return createLoader({
          credential,
          base: BASE,
          firstLine: FIRST_LINE,
          admission,
          accountKey,
          modelsFor: () => modelsFor(credential),
          // 能力发现走缓存优先，冷缓存最多等 PROBE_MS，超时先回兜底（后台请求继续跑）。
          probeCatalog: async () => {
            const hit = modelCache.get(accountKey)
            if (hit && Date.now() - hit.at < hit.ttl) return hit.rows
            const pending = modelsFor(credential)
            const winner = await Promise.race([
              pending.then((rows) => ({ rows })),
              new Promise((resolve) => {
                const timer = setTimeout(() => resolve({ timeout: true }), PROBE_MS)
                timer?.unref?.()
              }),
            ])
            return winner.rows ?? fellBackRows(FALLBACK_MODELS)
          },
        })
      },

      async usage(getAuth, _provider, { signal } = {}) {
        // BUG #91：getAuth 抛错按契约返回对象（error/windows/signIn），不把异常抛给宿主卡片，
        // 也不能当成「登录失效」——读不到账号库是本地故障，账号本身还在（kept）。
        let auth
        try { auth = await getAuth() } catch {
          return { error: "账号读取失败，请稍后重试", windows: [], signIn: "kept", actions: CARD_ACTIONS }
        }
        const credential = credentialOf(auth, fetchImpl)
        if (!credential) return { error: "未登录", windows: [], signIn: "expired" }
        // 额度读取按账号身份缓存：成功 60s、失败 5s（契约 §P4.3），并合并并发请求。
        // 键含 userId，防同设备多账号串缓存；路由/卡片会频繁读额度，不缓存等于每次都打上游。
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
            const value = usageValue(data, { credential, actions: CARD_ACTIONS, trialPlan: META.subscription?.plans?.[0] || "" })
            usageCache.set(cacheKey, { at: Date.now(), value, ttl: USAGE_TTL })
            return value
          } catch (error) {
            // 宿主取消不是上游失败：不写失败缓存，直接把取消抛回去。
            if (signal?.aborted) throw error
            // 读不到额度 ≠ 账号坏：只有真实鉴权失败才标 expired（HTTP 401 也算，BUG #75）。
            const expired = isAuthFailure(error?.message) || error?.status === 401
            // 失败时保留上一次的窗口值，避免卡片在抖动时闪成空白（契约 §P4.3 失败短缓存）。
            const value = usageFailureValue(error, { previous: hit?.value, expired, actions: CARD_ACTIONS })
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

    // 纯函数视图（测试/自检用）：不挂任何 tool / MCP 能力。
    _internal: {
      modelRows, modelMap, rateOf, rateValue, rateWasOf, discountFactor, explicitZero, tagOf, freeOf,
      quotaWindows, planFromUsage, FALLBACK_MODELS, admission, lastRates, noteRates,
      HIDDEN_MODELS, mergeHiddenModels,
      rateChanges: (key) => sharedRateChanges.get(key)?.changes ?? [],
    },
  }
}

/** 供 check.mjs 静态守卫断言清单里的并发上限没有被改回 16。 */
export const KBOT_MANIFEST_CONCURRENCY = META.maxConcurrency
