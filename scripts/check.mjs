import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const ROOT = resolve(process.argv[2] ?? ".")
const failures = []
const checks = []

function expect(condition, label, reason) {
  checks.push({ label, ok: Boolean(condition) })
  if (!condition) failures.push(`${label} ｜ ${reason}`)
}

const pkgPath = join(ROOT, "package.json")
expect(existsSync(pkgPath), "package.json 存在", "插件必须是 npm 包")
const pkg = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, "utf8")) : {}
const magpie = pkg.magpie ?? {}
const providers = magpie.providers ?? {}
const providerIds = Object.keys(providers)

expect(pkg.type === "module", "type 是 module", "magpie 用 import() 加载")
expect(/^\d+\.\d+\.\d+/.test(pkg.version ?? ""), "version 是语义化版本", "否则更新检测失效")
expect(Boolean(magpie.name), "magpie.name 存在", "已安装列表要显示")
expect(/[\u3400-\u9fff]/.test(magpie.name ?? "") && /[A-Za-z]/.test(magpie.name ?? ""), "magpie.name 是中文 + English", "只写一种语言，另一种语言搜不到")
expect(String(magpie.icon ?? "").startsWith("data:image/") || String(magpie.icon ?? "").startsWith("https://"), "magpie.icon 是 data URI 或 https", "其它形式会被丢弃")
expect(String(magpie.icon ?? "").length <= 1_572_864, "magpie.icon ≤ 1MB", "超限会被丢弃")
expect(magpie.carries === undefined, "无已作废的 magpie.carries", "宿主不读这个字段")
if (magpie.maxConcurrency !== undefined) {
  expect(Number.isInteger(magpie.maxConcurrency) && magpie.maxConcurrency >= 1 && magpie.maxConcurrency <= 1000, "magpie.maxConcurrency 是 1–1000 整数", "超出范围会被忽略")
}

expect(providerIds.length > 0, "有 magpie.providers", "渠道元数据唯一来源")
for (const id of providerIds) {
  const provider = providers[id]
  expect(provider.id === id, `providers.${id}.id 与键一致`, "id 要同时用于账号库与路由")
  const missing = ["name", "website", "icon", "subscription", "systemPrompt"].filter((field) => !provider[field])
  expect(missing.length === 0, `providers.${id} 字段齐全`, `缺少 ${missing.join("、")}`)
  expect(String(provider.icon ?? "").startsWith("data:image/") || String(provider.icon ?? "").startsWith("https://"), `providers.${id}.icon 是 data URI 或 https`, "其它形式会被丢弃")
  expect(typeof provider.systemPrompt?.source === "string" && provider.systemPrompt.source.length > 0, `providers.${id}.systemPrompt.source 存在`, "首行必须写明来源或标注未核实")
}

const entry = pkg.main ?? pkg.exports?.["."]?.import ?? pkg.exports?.["."] ?? "index.mjs"
const entryPath = join(ROOT, String(entry))
expect(existsSync(entryPath), `入口存在：${entry}`, "加载不到插件")

let pluginFns = []
if (existsSync(entryPath)) {
  try {
    const loaded = await import(pathToFileURL(entryPath).href)
    pluginFns = Object.entries(loaded).filter(([, value]) => typeof value === "function" && /Plugin$/.test(value.name ?? ""))
    expect(pluginFns.length > 0, "至少导出一个 XxxPlugin 函数", "没有插件函数等于不加载")
  } catch (error) {
    expect(false, "入口能被 import", String(error?.message ?? error))
  }
}

for (const [name, factory] of pluginFns) {
  try {
    const hooks = await factory({ client: {} })
    const shape = ["config", "auth", "provider", "chat.headers"].filter((key) => hooks?.[key] !== undefined)
    expect(shape.length > 0, `${name} 返回钩子`, "一个都没有就不是插件")
    if (hooks?.auth) {
      expect(typeof hooks.auth.provider === "string" && hooks.auth.provider.length > 0, `${name}.auth.provider 存在`, "账号库要按 provider 存")
      expect(providers[hooks.auth.provider] !== undefined, `${name}.auth.provider 在清单里`, "清单与代码不一致")
      const labels = (hooks.auth.methods ?? []).map((method) => method.label)
      expect(labels.length > 0, `${name} 至少一个登录方式`, "没有登录入口")
      expect(labels.every((label) => !/夸克|quark|chrome|edge/i.test(label)), `${name} 登录 label 不含浏览器名`, "label 要中性")
    }
  } catch (error) {
    expect(false, `${name} 能在空参数上加载`, String(error?.message ?? error))
  }
}

const sources = []
const walk = (dir) => {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", ".git", "native", "tests"].includes(item.name)) continue
    const full = join(dir, item.name)
    if (item.isDirectory()) walk(full)
    else if (/\.(mjs|js|cjs)$/.test(item.name) && !item.name.startsWith("check")) sources.push(full)
  }
}
walk(ROOT)

for (const file of sources) {
  const text = readFileSync(file, "utf8")
  expect(!/C:\\\\Users\\\\[A-Za-z0-9._-]+\\\\/.test(text), `${file.split(/[\\/]/).slice(-1)[0]} 无硬编码本机用户路径`, "换机器会失败")
  expect(!/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./.test(text), `${file.split(/[\\/]/).slice(-1)[0]} 无硬编码 JWT`, "看起来像真的 token")
  for (const provider of Object.values(providers)) {
    const display = provider.name
    if (display && display.length >= 3) {
      expect(!text.includes(display), `${file.split(/[\\/]/).slice(-1)[0]} 不写死渠道名「${display}」`, "渠道名只能在清单")
    }
  }
}

// 回归类静态守卫：把历轮自检确认的 bug 类固化成不变量，防止无声回退。
const readSrc = (rel) => { const p = join(ROOT, rel); return existsSync(p) ? readFileSync(p, "utf8") : "" }
const harnessSrc = readSrc("src/harness.mjs")
const loginSrc = readSrc("src/login-page.mjs")
const protocolSrc = readSrc("src/protocol.mjs")
const activitySrc = readSrc("src/activity.mjs")
const uopSrc = readSrc("src/uop.mjs")
const indexSrc = readSrc("index.mjs")
const accountSrc = readSrc("src/account.mjs")
const loaderSrc = readSrc("src/loader.mjs")
const rateSrc = readSrc("src/rate.mjs")
const quotaSrc = readSrc("src/quota.mjs")
const usageCardSrc = readSrc("src/usage-card.mjs")
const utilSrc = readSrc("src/util.mjs")
const admissionSrc = readSrc("src/admission.mjs")
const gatewaySrc = readSrc("src/gateway.mjs")
const watchSrc = readSrc("src/rate-watch.mjs")
// BUG #111：本机导入必须完整凭据优先，残缺目录不得遮蔽完整账号；无完整凭据时仍如实报错。
expect(/if \(values\.kps_wg && values\.sign_wg && values\.vcode\) return values/.test(accountSrc), "账号选择完整凭据优先", "BUG #111 回退：残缺目录遮蔽完整账号")
expect(/let partial = null/.test(accountSrc) && /return partial/.test(accountSrc), "无完整凭据时退回残缺候选如实报错", "BUG #111 回退：谎报没有账号")
expect(!/if \(values\.nickname && values\.uId && values\.utdId\) return values/.test(accountSrc), "不再首个部分匹配即返回", "BUG #111 回退")
// BUG #112：chat 入口必须校验 messages 形状，畸形一律 400 且不打上游（原先 TypeError 崩 loader / 空数组白花计费）。
expect(/!Array\.isArray\(rawMessages\) \|\| rawMessages\.length === 0/.test(loaderSrc), "messages 非空数组校验", "BUG #112 回退：字符串/数字崩 loader")
expect(/typeof message\.role !== "string" \|\| !message\.role/.test(loaderSrc), "messages 每项 role 校验", "BUG #112 回退：null 项读 role 崩")
expect(/if \(!messages\.length\)/.test(loaderSrc), "过滤后为空也 400", "BUG #112 回退：空 messages 打上游")
expect(!/const rawMessages = body\.messages \?\? \[\]/.test(loaderSrc), "不再用 ?? [] 掩盖畸形输入", "BUG #112 回退")
// BUG #113：上游真实 finish_reason 优先于 tool_calls 推断，流式与非流式共用一条规则。
expect(/export function resolveFinishReason/.test(protocolSrc), "resolveFinishReason 统一规则存在", "BUG #113 回退：length 被改写成 tool_calls")
expect(/finish_reason: resolveFinishReason\(finishReason, Boolean\(toolCalls\?\.length\)\)/.test(protocolSrc), "非流式走统一规则", "BUG #113 回退")
expect(/finishReason: resolveFinishReason\(finishReason, Boolean\(toolCalls\?\.length\)\)/.test(loaderSrc), "流式走统一规则", "BUG #113 回退：两条路径不一致")
expect(!/toolCalls\?\.length \? "tool_calls" : \(finishReason \|\| "stop"\)/.test(protocolSrc), "不再无条件用 tool_calls 覆盖上游原因", "BUG #113 回退")
// BUG #114：厂商字段走 toNum，null/空串是未知不是 0（否则伪造已耗尽窗口 / balance:0 / resetsAt:0）。
expect(/export const toNum = \(v\) => \(v == null \|\| v === "" \? undefined : Number\(v\)\)/.test(utilSrc), "模块级 toNum 存在", "BUG #114 回退：null 被当 0")
expect(/const balance = toNum\(data\?\.current_credits\)/.test(usageCardSrc), "balance 走 toNum", "BUG #114 回退：伪造 balance:0")
expect(/const total = toNum\(data\?\.monthly_credits\)/.test(quotaSrc) && /const remaining = toNum\(data\?\.current_credits\)/.test(quotaSrc), "回退分支走 toNum", "BUG #114 回退：伪造 used:100 窗口")
// #114 的意图是「没报就省略、绝不伪造 0」；#119 起改走 epochMs（内部仍用 toNum，且额外归一秒级）。
expect(/const grantAt = (?:toNum|epochMs)\(data\?\.next_grant_at\)/.test(quotaSrc), "next_grant_at 走空值守卫", "BUG #114 回退：resetsAt:0（1970）")
expect(!/Number\(data\?\.current_credits\)/.test(quotaSrc) && !/Number\(data\?\.monthly_credits\)/.test(quotaSrc) && !/Number\(data\?\.current_credits\)/.test(usageCardSrc), "不再裸 Number 读厂商额度字段", "BUG #114 回退")
// BUG #93/#95：meta/错误体读取必须全部纳入 withTimeout（headers 后 body stall 不得挂死）。
expect((harnessSrc.match(/withTimeout\(response\.text\(\)/g) ?? []).length >= 5, "harness 全部 response.text() 有超时兜底（≥5 处）", "BUG #93/#95 回退：body stall 会挂死")
expect((uopSrc.match(/withTimeout\(response\.text\(\)/g) ?? []).length >= 1, "uop response.text() 有超时兜底", "BUG #93 回退")
// BUG #97：非流式必须透传上游 finish_reason。
expect(protocolSrc.includes("reasoning, finishReason)"), "jsonCompletion 接收 finishReason 参数", "BUG #97 回退：length 截断被改写成 stop")
// BUG #98：登录页传输随实例，不得复活模块级 pageFetch。
expect(!loginSrc.includes("let pageFetch"), "登录页无模块级 pageFetch", "BUG #98 回退：并发实例互相接管传输")
expect(loginSrc.includes("qrToken(instanceFetch)"), "登录页 QR 走实例 fetcher", "BUG #98 回退")
// BUG #110：本地登录页 POST 体必须有体积上限与到达超时（无上限累积可被打爆内存 / 慢速滴流挂死）。
expect(loginSrc.includes("BODY_MAX_BYTES") && /bodyBytes > BODY_MAX_BYTES/.test(loginSrc), "登录页 POST 体体积上限", "BUG #110 回退：8MB 体照单全收")
expect(/rejectBody\(response, request, 413/.test(loginSrc), "超限回 413 并停读销毁", "BUG #110 回退")
expect(loginSrc.includes("BODY_MS") && /rejectBody\(response, request, 408/.test(loginSrc), "登录页请求体到达超时 408", "BUG #110 回退：慢速滴流挂住 handler")
expect(/request\.on\("error"/.test(loginSrc), "请求流 error 有守卫并清超时", "BUG #110 回退：未捕获流错误")
// BUG #100：鉴权文案分类必须锚定失败语境，裸"登录态"会误标肯定句。
expect(harnessSrc.includes("登录态(已)?("), "AUTH_FAILURE_RE 的登录态分支锚定失败词", "BUG #100 回退：肯定句误标 expired")
expect(!/\|登录态\|/.test(harnessSrc), "AUTH_FAILURE_RE 无裸登录态分支", "BUG #100 回退")
// BUG #101：并发领取的取消必须打标，未取消的共享调用方独立重发。
expect(activitySrc.includes("cancelled: true"), "claim 取消结果打 cancelled 标记", "BUG #101 回退：取消污染共享领取")
expect(activitySrc.includes("!shared?.cancelled"), "claim 共享路径检测取消污染", "BUG #101 回退")
// BUG #115（battle-tested P2）：领取单飞 Map 必须挂 globalThis，两份模块副本才共享。
expect(/const claimInflight = globalThis\[Symbol\.for\("magpie\.kbot\.claim"\)\] \?\?= new Map\(\)/.test(activitySrc), "claim 单飞挂 globalThis", "BUG #115 回退：跨副本重复 POST")
expect(!/^const claimInflight = new Map\(\)/m.test(activitySrc), "claim 单飞不再是模块级 Map", "BUG #115 回退")
// BUG #116：请求体非对象（null/字符串/数字/布尔/数组）必须在边界 400，不让 body.model 崩 loader。
expect(/if \(!body \|\| typeof body !== "object" \|\| Array\.isArray\(body\)\) return errorResponse\("请求体必须是 JSON 对象", 400\)/.test(loaderSrc), "loader 请求体形状守卫", "BUG #116 回退：null body 抛 TypeError")
// BUG #118：fetch(input, init) 必须合并 init（取消信号/body/headers），不能在 input 是 Request 时丢掉 init。
expect(/request = new Request\(input, init\)/.test(loaderSrc), "loader 统一 new Request(input, init) 合并", "BUG #118 回退：init 取消信号被丢，已取消仍计费")
expect(!/input instanceof Request \? input : new Request\(input, init\)/.test(loaderSrc), "loader 不再短路丢弃 init", "BUG #118 回退")
expect(/return errorResponse\(`请求无法构造：\$\{error\?\.message \|\| error\}`, 400\)/.test(loaderSrc), "Request 构造失败给 400", "BUG #118 回退：构造异常抛给宿主")
// BUG #119：resetsAt 必须毫秒——秒级 epoch 归一（契约 §P4.3 <1e11），两条路径都要走 epochMs。
expect(/export const epochMs = \(v\) =>/.test(utilSrc) && /n < 1e11 \? n \* 1000 : n/.test(utilSrc), "epochMs 秒级归一助手", "BUG #119 回退：重置时间显示 1970")
expect(/const resetAt = epochMs\(window\.reset_at\)/.test(quotaSrc), "三窗口 reset_at 走 epochMs", "BUG #119 回退")
expect(/const grantAt = epochMs\(data\?\.next_grant_at\)/.test(quotaSrc), "总额回退 next_grant_at 走 epochMs", "BUG #119 回退")
// BUG #120：额度缓存必须进程级共享（GUI 与网关两个实例），且必须有写入点。
expect(/const sharedUsage = globalThis\[Symbol\.for\("magpie\.kbot\.usage"\)\]/.test(indexSrc), "额度缓存进程级共享", "BUG #120 回退：多实例各打一次额度接口放大限流")
expect(/const usageCache = sharedUsage\.cache/.test(indexSrc), "usageCache 指向 sharedUsage.cache", "BUG #120 回退")
// BUG #121：目录形状守卫——坏行只跳过该行，非数组当空目录，绝不连坐整份厂商目录。
expect(/const rows = Array\.isArray\(rawRows\) \? rawRows : \[\]/.test(harnessSrc), "目录 rows 校验数组", "BUG #121 回退：非数组 filter 崩，整份目录退兜底")
expect(/if \(!item \|\| typeof item !== "object" \|\| Array\.isArray\(item\)\) return false/.test(harnessSrc), "目录坏行跳过", "BUG #121 回退：null 项读属性崩，整份目录退兜底")
expect(/typeof item\.model !== "string" \|\| !item\.model/.test(harnessSrc), "目录 model 必须非空字符串", "BUG #121 回退")
// BUG #117：登录页请求体按 Buffer 收齐再解码；非对象 payload 归一为 {}，不泄漏裸 TypeError。
expect(loginSrc.includes("Buffer.concat(chunks).toString(\"utf8\")"), "登录页请求体整体解码", "BUG #117 回退：跨分块 UTF-8 被截断")
expect(!/body \+= chunk/.test(loginSrc), "登录页不再逐块拼字符串", "BUG #117 回退")
expect(/if \(!payload \|\| typeof payload !== "object" \|\| Array\.isArray\(payload\)\) payload = \{\}/.test(loginSrc), "登录页 payload 形状守卫", "BUG #117 回退：null payload 泄漏 TypeError")
// BUG #103：insufficient 不得裸匹配（权限/存储不足会误标余额耗尽）。
expect(!/insufficient\|/.test(harnessSrc), "INSUFFICIENT_RE 无裸 insufficient 分支", "BUG #103 回退：权限不足被当额度不足")
// BUG #104：429 额度耗尽必须补网关 failCredit 命中词（否则指数重试放大 30–50s）。
expect(loaderSrc.includes("insufficientMessage"), "loader 有 insufficient 文案归一 helper", "BUG #104 回退：429 被网关指数重试")
expect(loaderSrc.includes("账号余额不足"), "insufficient 文案含余额不足命中词", "BUG #104 回退")
// BUG #105：只读 GET 连接层错误有界重试一次；POST 绝不重试。
expect(harnessSrc.includes("CONNECTION_RETRY_CODES"), "harness 有连接层重试白名单", "BUG #105 回退：ECONNRESET 即失败")
const fnBody = (src, name) => { const i = src.indexOf(`export async function ${name}(`); if (i < 0) return ""; const j = src.indexOf("\nexport ", i + 10); return src.slice(i, j < 0 ? src.length : j) }
expect(!fnBody(harnessSrc, "openChatStream").includes("CONNECTION_RETRY_CODES") && !fnBody(harnessSrc, "chat").includes("CONNECTION_RETRY_CODES"), "连接层重试不覆盖 chat POST", "双倍计费风险")
// BUG #106：usage 卡片 user/balance 扩展字段。
expect(usageCardSrc.includes("credential?.nickname ? { user: credential.nickname }"), "usage 上报 user 昵称", "BUG #106 回退：卡片缺用户")
expect(usageCardSrc.includes("Number.isFinite(balance) ? { balance }"), "usage 上报 balance（有限数才给）", "BUG #106 回退：卡片缺积分余额")
// BUG #107：O9 Retry-After 数字封顶 / HTTP-date 换算 / 非法回退默认。
expect(harnessSrc.includes("function parseRetryAfter(") && harnessSrc.includes("RETRY_AFTER_CAP"), "harness 有 O9 合规 Retry-After 解析", "BUG #107 回退：HTTP-date 变 5 秒或超大值挂死")
expect(harnessSrc.includes("parseRetryAfter(response.headers.get(\"retry-after\"))"), "429 使用合规解析器", "BUG #107 回退")
// BUG #108：模型级 token 错误必须 403 kept，不能泛化 token/expired 判 401。
expect(harnessSrc.includes("MODEL_SCOPE_RE"), "harness 有模型级 token 错误排除正则", "BUG #108 回退：模型级错误打死整账号")
expect(harnessSrc.includes("error.status = 403") && harnessSrc.includes("error.signIn = \"kept\""), "模型级错误映射 403 kept", "BUG #108 回退")
// BUG #109：流式与非流式都必须有总时长上限（慢速滴流会一直续空闲看门狗）。
expect(harnessSrc.includes("export const TOTAL_MS"), "harness 导出总时长上限常量", "BUG #109 回退：流式无法引用上限")
expect(/consumeChatStream\(upstream[\s\S]{0,420}totalMs: TOTAL_MS/.test(loaderSrc), "流式消费传入 totalMs 上限", "BUG #109 回退：滴流永不收口")
expect(/totalMs: opts\.totalMs \|\| TOTAL_MS/.test(harnessSrc), "非流式 chat 传入 totalMs 上限", "BUG #109 回退")

// 倍率（契约 §P4.2）：`rate` 必须是 `"xN"` 字符串，来源是厂商 coefficient 或价目表 cost.input；
// 没证据就不写这个键 —— 写 0 会被宿主当「没给」，写 1 是伪造。
expect(/export const rateText = \(n\) =>/.test(rateSrc) && /return `x\$\{/.test(rateSrc), "倍率格式化助手存在（xN 字符串）", "rate 写数字/裸值会被宿主丢掉")
expect(/export function rateValue\(raw\)/.test(rateSrc), "coefficient 解析助手存在", "厂商倍率槽位被忽略")
expect(/export function rateOf\(item\)/.test(rateSrc), "倍率来源优先级助手存在", "没有倍率推导路径")
expect(/const quoted = rateValue\(item\?\.coefficient\)/.test(rateSrc), "coefficient 优先于价目表", "厂商倍率被价目表覆盖")
expect(/const price = toNum\(item\?\.cost\?\.input\)/.test(rateSrc), "价目表走 toNum（null/空串是没报不是 0）", "#114 口径回退")
expect(/\.\.\.\(rate \? \{ rate \} : \{\}\)/.test(indexSrc), "只在有倍率时写 rate 键", "无证据时写了 rate:0")
expect(!/[{,]\s*rate:\s*0\s*[,}]/.test(indexSrc), "不写 rate:0", "0 会被宿主当「没给」，且掩盖缺失")
expect(/free: freeOf\(item, rate\)/.test(indexSrc), "free 走 freeOf（vendor 文字或显式 0 倍）", "写死 false 会让真免费模型进不去免费档")
expect(!/free:\s*[^,\n]*rate\s*===?\s*0/.test(indexSrc), "free 不由「价目表 0」反推", "battle-tested：rate=0 ≠ 免费")
expect(/const tag = tagOf\(item\)/.test(indexSrc) && /\.slice\(0, 16\)/.test(rateSrc), "促销标签截断到 16 字符", "§P4.2：tag 超过 16 字符会被丢弃")
expect(/cost: \{ input: 0\.8, output: 2\.7/.test(indexSrc), "兜底目录带实测价目表", "live 失败时倍率全空白")
expect(/reasoningEffortList: \[\{ value: "low" \}, \{ value: "medium" \}, \{ value: "xhigh" \}\]/.test(indexSrc), "兜底目录带实测思考档", "live 失败时模型选择器少一档")
// 显式 0 倍（限免）必须能和「没给」区分：`coefficient: 0` → `"x0.0"`；价目表 0 仍然不写 rate。
expect(/export function explicitZero\(raw\)/.test(rateSrc) && /if \(explicitZero\(item\?\.coefficient\)\) return "x0\.0"/.test(rateSrc), "显式 0 倍写 x0.0", "限免模型被当成「没给倍率」")
// 折扣前倍率：只有能唯一解出折扣时才写，解不出就省略。
expect(/export function discountFactor\(text\)/.test(rateSrc) && /export function rateWasOf\(item, rate\)/.test(rateSrc), "rateWas 折扣解析存在", "打折时选择器只有一个数")
expect(/\.\.\.\(rateWas \? \{ rateWas \} : \{\}\)/.test(indexSrc), "只在解出折扣时写 rateWas", "编造原价倍率")

// 并发闸门（#122）：进程级共享 + release 幂等 + 额度耗尽不冻结账号。
expect(/const GATE = Symbol\.for\("magpie\.kbot\.admission"\)/.test(admissionSrc), "闸门状态挂 globalThis", "GUI 与网关各一份闸门等于没闸门")
expect(/let released = false/.test(admissionSrc), "release 幂等", "重复归还把并发上限越放越大")
expect(/cooldownMaxSec|COOLDOWN_MAX_SEC/.test(admissionSrc), "冷却时长有上限", "Retry-After 巨大值把账号长期冻死")
expect(/if \(error\?\.insufficient\) return undefined/.test(loaderSrc), "额度耗尽不冻结账号", "会盖掉「余额不足」误报「限流冷却」")
expect(/ADMISSION_NOTICE/.test(loaderSrc) && /非欠费/.test(loaderSrc), "限流文案明说非欠费", "T20：纯 rate 词会被网关指数重试")
expect(!/handedToStream = true[\s\S]{0,200}releaseQuietly\(lease\)\s*\}\s*$/.test(loaderSrc) && /if \(!handedToStream\) releaseQuietly\(lease\)/.test(loaderSrc), "流式名额交给流释放", "流式请求提前归还名额，闸门失效")
expect(/defaultAdmissionLimit/.test(admissionSrc), "闸门宽度不超过清单上限", "闸门比宿主放行上限还宽")
expect(/maxConcurrency: 6|"maxConcurrency": 6/.test(readSrc("package.json")), "清单并发降到 6（实测额度窗口）", "16 并发在小额度账号上自撞 429")

// 网关策略（P3）：只读宿主字段，稳定排序，绝不自己估算 used。
expect(/export const strategies = \{/.test(gatewaySrc), "网关策略导出存在", "多账号没有权重路由")
expect(/seat\.resting/.test(gatewaySrc) && /seat\.soon/.test(gatewaySrc), "冷却/将满账号排最后", "把请求派给刚冷却的账号")
expect(!/fetch\(|require\(/.test(gatewaySrc), "策略文件无 I/O（moejs 约束）", "网关策略里做 I/O 会被 20ms 预算杀掉")

// 目录探测（P1）：缓存优先 + 短预算，冷启动不把 SDK 探测卡在上游。
expect(/const PROBE_MS = 2_000/.test(indexSrc) && /Promise\.race\(/.test(indexSrc), "能力发现走缓存优先 + 预算", "SDK 探测被上游抖动拖住")
expect(/fellBackRows\(FALLBACK_MODELS\)/.test(indexSrc), "探测超时回兜底（带 fellBack 标记）", "探测超时把兜底当权威")

// 倍率快照（P2）：进程级，用来回答「这次刷新变了什么」。
expect(/Symbol\.for\("magpie\.kbot\.rateWatch"\)/.test(watchSrc), "倍率快照进程级共享", "两个实例各比各的，比不出变化")

// 会话自愈（陷阱 #604）：落盘 wg 三元组会过期，用 ticket 现算一次重试即可续命；只对鉴权类、只重试一次。
expect(/export function wgMint\(account\)/.test(harnessSrc), "wg 现算助手存在", "落盘三元组过期后只能让用户重登")
expect(/async function withWgRetry\(account, run\)/.test(harnessSrc), "wg 过期自愈外壳存在", "过期即 403，目录/对话全断")
expect((harnessSrc.match(/withWgRetry\(account,/g) ?? []).length >= 3, "目录/对话/额度都接自愈", "只修一条路径，另外两条仍 403")
expect(/if \(account\.wgMinted\) return false/.test(harnessSrc), "自愈只做一次", "鉴权失败会无限重试")
expect(/status !== 401 && status !== 403/.test(harnessSrc), "只对鉴权状态码自愈", "5xx/模型错误被重发，双重计费")
expect(!/withWgRetry[\s\S]{0,200}CONNECTION_RETRY_CODES/.test(harnessSrc), "自愈不与连接层重试混用", "两套重试叠加放大请求")

// 隐藏模型（陷阱 #604）：服务端存在但目录不列的三条；必须有实证、不编价目、可关。
expect(/const HIDDEN_MODELS = Object\.freeze\(\[/.test(indexSrc), "隐藏模型清单存在", "隐藏通道白干")
expect(/qwen3\.7-plus/.test(indexSrc) && /qwen3\.7-max/.test(indexSrc) && /deepseek-v4-flash-0731/.test(indexSrc), "三条实测存在的隐藏模型都在", "漏一条")
expect(/mergeHiddenModels\(await listModels\(account\), hiddenModelsEnabled\)/.test(indexSrc), "目录成功后合并隐藏模型", "隐藏模型进不了宿主目录")
expect(/if \(!rows\.length\) return rows/.test(indexSrc), "空目录不补位", "把上游失败伪装成成功目录")
expect(!/model: "qwen3\.7-plus"[\s\S]{0,160}?cost:/.test(indexSrc), "隐藏模型不编造价目表", "无证据的 cost 会伪造倍率")
expect(/hiddenModelsEnabled = options\?\.hiddenModels !== false/.test(indexSrc), "隐藏模型可关", "无法回滚到厂商目录")

for (const check of checks) console.log(`${check.ok ? "✓" : "✗"} ${check.label}`)
console.log(`\n通过 ${checks.filter((c) => c.ok).length} · 失败 ${failures.length}`)
if (failures.length) {
  console.log("\n失败明细：")
  for (const failure of failures) console.log(`  - ${failure}`)
  process.exit(1)
}
