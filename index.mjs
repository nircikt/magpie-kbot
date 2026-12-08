import { readFileSync } from "node:fs"
import { readAccount } from "./src/account.mjs"
import { chat, consumeChatStream, listModels, openChatStream, readUsage } from "./src/harness.mjs"
import { checkinStatus } from "./src/activity.mjs"
import { encodeChunk, encodeDone, encodeUsageChunk, errorResponse, jsonCompletion, newCompletionId, sseHeaders } from "./src/protocol.mjs"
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
  { model: "qwen3.8-flash", name: "Qwen3.8-Flash", contextWindow: 1000000, maxTokens: 128000 },
  { model: "qwen3.8-max", name: "Qwen3.8-Max", contextWindow: 1000000, maxTokens: 128000 },
  { model: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", contextWindow: 1000000, maxTokens: 384000 },
  { model: "deepseek-v4.1-flash-1017", name: "DeepSeek-v4.1-flash", contextWindow: 1000000, maxTokens: 384000 },
  { model: "glm-5.3", name: "glm-5.3", contextWindow: 1048576, maxTokens: 131072 },
  { model: "kimi-k2.7-code", name: "kimi-k2.7-code", contextWindow: 229376, maxTokens: 16384 },
  { model: "MiniMax-M2.5", name: "MiniMax-M2.5", contextWindow: 196608, maxTokens: 32768 },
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

function credentialOf(auth) {
  try {
    const parsed = JSON.parse(String(auth?.key || auth?.access || "{}"))
    if (!parsed.utdId) return null
    // 扫码登录存的是 Wsg 密文（base64 串），本机导入存的是原始 utdid（axT79...）。
    // 两种形态都能用，但缓存键要归一，避免同一账号两份模型缓存。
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

function modelRows(models) {
  const seen = new Set()
  const rows = []
  for (const item of models) {
    if (seen.has(item.model)) continue
    seen.add(item.model)
    const id = item.model
    const name = item.name === "默认" ? `${id}（默认）` : item.name || id
    const image = item.multimodal === true
    const efforts = Array.isArray(item.reasoningEffortList)
      ? [...new Set(item.reasoningEffortList.map((effort) => String(effort?.value ?? "").trim()).filter(Boolean))]
      : []
    rows.push({
      id,
      name,
      api: { id, url: BASE, npm: SDK },
      status: "active",
      modalities: { input: image ? ["text", "image"] : ["text"], output: ["text"] },
      capabilities: {
        reasoning: item.deepThinking === true || efforts.length > 0,
        toolcall: false,
        attachment: false,
        input: { text: true, image, audio: false, video: false, pdf: false },
        output: { text: true },
      },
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

function quotaWindows(data) {
  const windows = []
  const total = Number(data.monthly_credits || 0)
  const remaining = Number(data.current_credits || 0)
  if (total > 0) {
    const used = Math.max(0, total - remaining)
    windows.push({
      name: "额度",
      amount: used,
      limit: total,
      used: Math.round((used / total) * 10000) / 100,
      unit: "额度",
      display: `剩余 ${remaining} / ${total.toLocaleString("zh-CN")}`,
    })
  }
  for (const [key, label] of [["five_hours", "5 小时限额"], ["week", "7 天限额"]]) {
    const window = data[key]
    if (!window) continue
    const percent = Number(window.remaining_percentage)
    const limit = Number(window.limit || 0)
    const remainingCount = Number(window.remaining || 0)
    const usedCount = limit > 0 ? Math.max(0, limit - remainingCount) : 0
    const used = Number.isFinite(percent) ? Math.max(0, Math.round((100 - percent) * 100) / 100) : 0
    windows.push({
      ...(limit > 0 ? { amount: usedCount, limit } : {}),
      name: label,
      used,
      unit: "额度",
      display: Number.isFinite(percent) ? `剩余 ${percent}%` : `剩余 ${window.remaining}`,
    })
  }
  return windows
}

function planFromUsage(data) {
  const trialPlan = META.subscription?.plans?.[0] || ""
  if (!data?.member_name) return trialPlan
  return data.member_type === "NORMAL" ? trialPlan : data.member_name
}

async function planOf(account) {
  try {
    return planFromUsage(await readUsage(account))
  } catch {
    return META.subscription?.plans?.[0] || ""
  }
}

async function completeLogin(serviceTicket, kind) {
  const utdid = newUtdId()
  const info = await basicInfoByTicket({ ticket: serviceTicket, utdid })
  const account = {
    nickname: info.nickname,
    userId: info.uid,
    utdId: wsgEncrypt(utdid),
    serviceTicket: info.serviceTicket || serviceTicket,
    kpsWg: "",
    signWg: "",
    vcode: "",
  }
  return {
    type: "success",
    access: authKey(account),
    refresh: "",
    expires: 0,
    accountId: account.nickname || account.userId,
    uid: account.userId,
    metadata: { kind, nickname: account.nickname, plan: await planOf(account) },
  }
}

function failedLogin(error) {
  return { type: "failed", error: String(error?.message || error) }
}

export async function KbotPlugin() {
  const modelCache = new Map()
  const modelsFor = async (account, force = false) => {
    if (!force && modelCache.has(account.utdId)) return modelCache.get(account.utdId)
    try {
      const rows = await listModels(account)
      const models = rows.length ? rows : FALLBACK_MODELS
      modelCache.set(account.utdId, models)
      return models
    } catch {
      return FALLBACK_MODELS
    }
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
                  const result = await startLoginPage({ open: true })
                  return await completeLogin(result.serviceTicket, "quark-web")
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
              const plan = await planOf(account)
              return {
                type: "success",
                key: authKey(account),
                accountId: String(inputs?.note || "").trim() || account.nickname,
                uid: account.userId,
                metadata: { kind: "quark-account", nickname: account.nickname, plan },
              }
            } catch (error) {
              return { type: "failed", error: String(error?.message || error) }
            }
          },
        },
      ],

      async refresh(auth) {
        const credential = credentialOf(auth)
        if (!credential) return undefined
        if (!credential.userDataDir) return undefined
        try {
          return { key: authKey(readAccount(credential.userDataDir)) }
        } catch {
          return undefined
        }
      },

      async loader(getAuth) {
        const auth = await getAuth()
        const credential = credentialOf(auth)
        if (!credential) return {}
        return {
          baseURL: BASE,
          apiKey: "no-auth",
          headers: {},
          async fetch(input, init) {
            const request = input instanceof Request ? input : new Request(input, init)
            const url = new URL(request.url)
            if (!/\/chat\/completions$/.test(url.pathname)) {
              return new Response(JSON.stringify({ error: { message: "只支持 chat/completions" } }), { status: 404 })
            }
            let body
            try { body = await request.json() } catch { return errorResponse("请求体不是 JSON", 400) }
            const models = await modelsFor(credential)
            const requested = models.find((item) => item.model === body.model) || models.find((item) => item.name === body.model) || models[0]
            const completionId = newCompletionId()
            const messages = withOfficialFirstLine((body.messages ?? []).map((message) => ({
              role: message.role === "developer" ? "system" : message.role,
              content: typeof message.content === "string"
                ? message.content
                : Array.isArray(message.content)
                  ? message.content.map((part) => part?.text ?? "").join("")
                  : "",
            })).filter((message) => message.content))

            if (body.stream === false) {
              let text = ""
              try {
                const { usage } = await chat(credential, {
                  model: requested.model,
                  messages,
                  extra: body.max_tokens || body.max_completion_tokens ? { max_completion_tokens: body.max_tokens || body.max_completion_tokens } : {},
                  onDelta: (delta) => { text += delta },
                })
                return new Response(JSON.stringify(jsonCompletion(completionId, body.model, text, usage)), {
                  status: 200,
                  headers: { "content-type": "application/json; charset=utf-8" },
                })
              } catch (error) {
                return errorResponse(error?.message || error, error?.status || 502)
              }
            }

            const extra = body.max_tokens || body.max_completion_tokens ? { max_completion_tokens: body.max_tokens || body.max_completion_tokens } : {}
            const encoder = new TextEncoder()
            const abortController = new AbortController()
            if (request.signal) request.signal.addEventListener("abort", () => abortController.abort(), { once: true })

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
              return errorResponse(error?.message || error, error?.status || 502)
            }

            const stream = new ReadableStream({
              async start(controller) {
                const push = (value) => controller.enqueue(encoder.encode(value))
                try {
                  push(encodeChunk(completionId, body.model, { delta: { role: "assistant" } }))
                  const { usage } = await consumeChatStream(upstream, {
                    signal: abortController.signal,
                    onDelta: (delta) => push(encodeChunk(completionId, body.model, { delta: { content: delta } })),
                  })
                  push(encodeChunk(completionId, body.model, { finishReason: "stop" }))
                  // 透传上游真实 token 用量，宿主/账本不再记为 0。
                  if (usage) push(encodeUsageChunk(completionId, body.model, usage))
                  push(encodeDone())
                } catch (error) {
                  // 流已开始，无法改状态码；用 SSE 错误帧明确告知，而不是伪装成正文。
                  const notice = `[上游错误] ${String(error?.message || error)}`
                  push(`data: ${JSON.stringify({ error: { message: notice, type: "upstream_error" } })}\n\n`)
                  push(encodeDone())
                } finally {
                  controller.close()
                }
              },
              cancel() { abortController.abort() },
            })
            return new Response(stream, { status: 200, headers: sseHeaders() })
          },
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        const credential = credentialOf(auth)
        if (!credential) return { error: "未登录", windows: [] }
        try {
          const data = await readUsage(credential)
          return { windows: quotaWindows(data), plan: planFromUsage(data) }
        } catch (error) {
          return { error: String(error?.message || error), windows: [] }
        }
      },

      // 积分活动（签到）：只报服务端实证，查不到就引导手动领取，不虚报。
      async checkin(getAuth) {
        return checkinStatus(getAuth)
      },
    },

    provider: {
      id: PROVIDER,
      async models(_provider, { auth } = {}) {
        const credential = credentialOf(auth)
        if (!credential) return modelMap(FALLBACK_MODELS)
        return modelMap(await modelsFor(credential))
      },
    },

    "chat.headers": async () => {},
  }
}
