import { chat, consumeChatStream, openChatStream, TOTAL_MS } from "./harness.mjs"
import { encodeChunk, encodeDone, encodeUsageChunk, errorResponse, jsonCompletion, newCompletionId, resolveFinishReason, sseHeaders } from "./protocol.mjs"
import { withOfficialFirstLine } from "./prompt.mjs"

/**
 * 网关 loader：把宿主发来的 OpenAI 请求翻译成 kbot 的签名 HTTP 调用。
 *
 * 分三段，边界清楚（上一版是一个 215 行的单函数，改一处要看三遍）：
 *   ① 路由与形状校验：/models（SDK 能力发现）、未知路径 404、请求体与 messages 一律边界 400；
 *   ② 透传白名单：只搬运上游实测支持的条件（tools/tool_choice/温度/seed/response_format…），
 *      思考链走 `enable_thinking`（上游只认这个）；
 *   ③ 执行：先取账号级并发名额，再走非流式 / SSE 两条分支，任何路径都保证释放名额，
 *      上游 429 顺便把账号冻结一段时间（由 src/admission.mjs 记账）。
 */

/** 429 文案必须同时命中网管的 rate + credit + broke 词，并明说「非欠费」，否则会被指数重试放大（battle-tested T20）。 */
const ADMISSION_NOTICE = "账号已被限流（并发/频率，非欠费：余额与积分充足，无需充值）"

function admissionResponse(reason, retryAfterSec) {
  const wait = Number.isFinite(Number(retryAfterSec)) ? Math.max(1, Math.ceil(Number(retryAfterSec))) : 5
  const text = reason === "cooldown"
    ? `${ADMISSION_NOTICE}：冷却 ${wait} 秒后可重试`
    : `${ADMISSION_NOTICE}：本账号并发已满，约 ${wait} 秒后自动放行`
  return errorResponse(text, 429, { retryAfter: wait, type: "rate_limited" })
}

function insufficientMessage(message) {
  return `账号余额不足（积分/额度已耗尽）：${message}`
}

/** 上游 429 → 冻结账号。只认状态码与 Retry-After，不猜文案。 */
function cooldownSecondsOf(error) {
  const status = Number(error?.status)
  if (status !== 429 && status !== 529) return undefined
  // 额度耗尽也是 429，但那是「钱花完了」不是「打太快」：冻结账号只会让用户看到
  // 「限流冷却」而不是真正的「余额不足」，反而误导。这类错误交给宿主判 failCredit。
  if (error?.insufficient) return undefined
  const raw = Number(error?.retryAfter)
  return Number.isFinite(raw) && raw > 0 ? raw : 15
}

export function createLoader({
  credential,
  base,
  firstLine = "",
  modelsFor,
  probeCatalog,
  admission,
  accountKey,
}) {
  const releaseQuietly = (lease) => {
    try { lease?.release?.() } catch {}
  }
  const modelListRoute = async () => {
    const rows = await probeCatalog()
    return new Response(JSON.stringify({
      object: "list",
      data: rows.map((item) => ({ id: item.model, object: "model", owned_by: "quark", created: 0 })),
    }), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } })
  }

  return {
    baseURL: base,
    apiKey: "no-auth",
    headers: {},
    async fetch(input, init) {
      // BUG #118：fetch(input, init) 的契约是 init 覆盖合并到 input 上。
      // 按「input 已是 Request 就直接用」短路会把 init 整个丢掉：宿主用 (Request, {signal})
      // 传取消信号时实测仍打上游并计费。统一走 new Request(input, init)。
      let request
      try {
        request = new Request(input, init)
      } catch (error) {
        return errorResponse(`请求无法构造：${error?.message || error}`, 400)
      }
      // 客户端早已断开：任何路由都不再打上游（含目录发现），直接 499。
      if (request.signal?.aborted) return errorResponse("客户端已取消", 499)
      const url = new URL(request.url)

      // ① 路由
      if (/\/models$/.test(url.pathname)) return modelListRoute()
      if (!/\/chat\/completions$/.test(url.pathname)) {
        return new Response(JSON.stringify({ error: { message: "只支持 chat/completions 与 models" } }), {
          status: 404,
          headers: { "content-type": "application/json; charset=utf-8" },
        })
      }

      // ② 请求体与 messages 形状（畸形一律 400，零上游调用）
      let body
      try { body = await request.json() } catch { return errorResponse("请求体不是 JSON", 400) }
      if (!body || typeof body !== "object" || Array.isArray(body)) return errorResponse("请求体必须是 JSON 对象", 400)
      if (!body.model) return errorResponse("缺少 model 字段", 400)

      const models = await modelsFor()
      // BUG #87：未知模型必须 404 model_not_found，绝不静默替换成目录第一个模型。
      const requested = models.find((item) => item.model === body.model) || models.find((item) => item.name === body.model)
      if (!requested) {
        return errorResponse(`模型不存在：${body.model}。可用模型：${models.map((item) => item.model).join("、")}`, 404, { type: "model_not_found" })
      }

      const rawMessages = body.messages
      if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
        return errorResponse("messages 必须是非空数组", 400)
      }
      if (rawMessages.some((message) => !message || typeof message !== "object" || Array.isArray(message) || typeof message.role !== "string" || !message.role)) {
        return errorResponse("messages 每一项必须是带 role 字符串的对象", 400)
      }
      // BUG #88：非文本 content 必须 400 明示，不能静默丢图后让模型在缺输入的情况下作答。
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
      }).filter((message) => message.content || message.tool_calls || message.role === "tool"), firstLine)
      if (!messages.length) {
        return errorResponse("messages 过滤后为空：没有可用的文本内容或工具调用", 400)
      }

      // 透传白名单：上游实测支持 tools/tool_choice（回 tool_calls 帧）。
      const extra = {}
      const maxTokens = body.max_tokens || body.max_completion_tokens
      if (maxTokens) extra.max_completion_tokens = maxTokens
      if (Array.isArray(body.tools) && body.tools.length) extra.tools = body.tools
      if (body.tool_choice !== undefined) extra.tool_choice = body.tool_choice
      if (body.parallel_tool_calls !== undefined) extra.parallel_tool_calls = body.parallel_tool_calls
      for (const key of ["temperature", "top_p", "presence_penalty", "frequency_penalty", "stop", "seed", "response_format"]) {
        if (body[key] !== undefined) extra[key] = body[key]
      }
      // 思维链：上游只认 enable_thinking，reasoning_effort/thinking 实测无效；显式关闭优先。
      const reasoningCapable = requested.deepThinking === true || (requested.reasoningEffortList?.length ?? 0) > 0
      const thinkingOff = body.enable_thinking === false
        || body.reasoning_effort === "none"
        || body.thinking?.type === "disabled"
        || body.reasoning === false
      if (reasoningCapable) extra.enable_thinking = !thinkingOff

      // ③ 执行：先拿并发名额（宿主不知道这家厂商的额度有多小）
      const lease = admission ? await admission.acquire(accountKey, { signal: request.signal }) : { ok: true, release() {} }
      if (!lease.ok) {
        if (lease.reason === "canceled") return errorResponse("客户端已取消", 499)
        return admissionResponse(lease.reason, lease.retryAfterSec)
      }

      // 流式响应在 fetch 返回后还在跑，名额必须交给流自己释放；
      // 若在 finally 里提前归还，等于流式请求完全不占名额（闸门形同虚设）。
      let handedToStream = false
      try {
        // OpenAI 语义：stream 缺省或 false = 非流式，只有显式 true 才走 SSE。
        if (body.stream !== true) {
          const abortController = new AbortController()
          if (request.signal?.aborted) abortController.abort()
          else if (request.signal) request.signal.addEventListener("abort", () => abortController.abort(), { once: true })
          if (abortController.signal.aborted) return errorResponse("客户端已取消", 499)
          try {
            const { usage, toolCalls, text, reasoning, finishReason } = await chat(credential, {
              model: requested.model,
              messages,
              extra,
              onDelta: () => {},
              signal: abortController.signal,
            })
            if (abortController.signal.aborted) return errorResponse("客户端已取消", 499)
            return new Response(JSON.stringify(jsonCompletion(newCompletionId(), body.model || requested.model, text, usage, toolCalls, reasoning, finishReason)), {
              status: 200,
              headers: { "content-type": "application/json; charset=utf-8" },
            })
          } catch (error) {
            if (abortController.signal.aborted) return errorResponse("客户端已取消", 499)
            const cool = cooldownSecondsOf(error)
            if (cool !== undefined) admission?.markCooldown(accountKey, cool)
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
        const completionId = newCompletionId()
        const modelId = body.model || requested.model

        // 两阶段：先确认上游握手成功，鉴权/签名/业务错误在返回 200 之前以真实状态码抛出。
        let upstream
        try {
          upstream = await openChatStream(credential, {
            model: requested.model,
            messages,
            signal: abortController.signal,
            extra,
          })
        } catch (error) {
          const cool = cooldownSecondsOf(error)
          if (cool !== undefined) admission?.markCooldown(accountKey, cool)
          if (abortController.signal.aborted) return errorResponse("客户端已取消", 499)
          return errorResponse(error?.insufficient ? insufficientMessage(error?.message || error) : (error?.message || error), error?.status || 502, {
            signIn: error?.signIn,
            retryAfter: error?.retryAfter,
            type: error?.insufficient ? "insufficient_quota" : undefined,
          })
        }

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
              const { usage, finishReason, toolCalls } = await consumeChatStream(upstream, {
                signal: abortController.signal,
                // BUG #109：上游每 <60s 滴一帧会一直续空闲看门狗，没有总时长上限就永不收口。
                totalMs: TOTAL_MS,
                onFrame: (delta) => push(encodeChunk(completionId, modelId, { delta })),
              })
              push(encodeChunk(completionId, modelId, { finishReason: resolveFinishReason(finishReason, Boolean(toolCalls?.length)) }))
              if (usage) push(encodeUsageChunk(completionId, modelId, usage))
              push(encodeDone())
            } catch (error) {
              const cool = cooldownSecondsOf(error)
              if (cool !== undefined) admission?.markCooldown(accountKey, cool)
              // 流已开始，无法改状态码；用 SSE 错误帧明确告知，而不是伪装成正文。
              const notice = `[上游错误] ${error?.insufficient ? insufficientMessage(String(error?.message || error)) : String(error?.message || error)}`
              push(`data: ${JSON.stringify({ error: { message: notice, type: "upstream_error" } })}\n\n`)
              push(encodeDone())
            } finally {
              releaseQuietly(lease)
              if (!closed) {
                closed = true
                try { controller.close() } catch {}
              }
            }
          },
          cancel() {
            closed = true
            abortController.abort()
            releaseQuietly(lease)
          },
        })
        handedToStream = true
        return new Response(stream, { status: 200, headers: sseHeaders() })
      } finally {
        // 非流式与异常路径在离开作用域时归还名额；release 自身幂等，重复调用安全。
        if (!handedToStream) releaseQuietly(lease)
      }
    },
  }
}
