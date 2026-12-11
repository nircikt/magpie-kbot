# Kbot Provider for Magpie

把 Kbot 网页服务接入 Magpie 的 provider 插件

## 功能

- **聊天**：OpenAI 兼容的 `/v1/chat/completions`，流式（SSE）与非流式都支持；`stream` 缺省按 OpenAI 语义走非流式 JSON。
- **工具调用**：完整支持 `tools` / `tool_choice`，流式与非流式都会回 `tool_calls` 与 `finish_reason:"tool_calls"`；多轮工具消息（`role:"tool"` 与 `tool_call_id`）原样转发。
- **推理（思维链）**：对上游标记深度思考的模型默认开启 `enable_thinking`，流式透传 `delta.reasoning_content`，非流式回 `message.reasoning_content`；可用 `enable_thinking:false`、`reasoning_effort:"none"` 或 `thinking.type:"disabled"` 请求关闭（会原样下发给上游，是否完全抑制思维链取决于厂商模型实现，实测部分模型仅缩短不等于清零）。
- **结构化输出**：透传 `response_format`（`json_object` 实测可用）与 `seed`。
- **用量**：透传上游真实 `prompt_tokens` / `completion_tokens` / `total_tokens`，不写 0。
- **模型目录**：运行时从服务端拉取真实模型清单（上下文窗口、输出上限、推理档位、价格），失败时才用内置兜底表并打 `fellBack` 标记；成功缓存 10 分钟、失败 30 秒、并发请求合并。纯文本通道，不声明视觉（见下）。
- **额度**：5 小时、7 天、月三个进度窗口，用量取服务端原始值（不靠百分比反算），各带重置倒计时；套餐名从额度接口读取。
- **积分活动状态**：按契约返回 `outcome`，查询"今日签到是否已领取"时**只认服务端流水实证**（明确字段或当日入账流水，含 `/1/right/bill` 的 `todayGifted`）；有实证报 `done`（`until` 为北京时间次日 00:00），本通道无签到接口且查不到实证就如实报 `inactive`（不带 `until`，宿主当天稍后重试），绝不报 `captcha`（那会误导宿主显示"需要验证码"），也不把"活动存在"谎报成"已发放"。
- **会员赠送领取**：额度卡片按钮「领取会员赠送」（`auth.action` id `claim-gift`），对接官方一次性活动领取端点；服务端幂等，并发双击合并为同一上游请求，结果如实转述（CLAIMED / ALREADY_CLAIMED / NOT_STARTED / NOT_ELIGIBLE 及原因）。
- **登录**：浏览器登录（二维码 / 手机号短信，本地一次性登录页）与从本机导入两种入口。

## 登录方式

1. **浏览器登录**：插件在本机打开自建登录页，提供官方二维码与手机号两种入口。
2. **从本机导入**：读取本机已登录账号的扩展存储。

登录只负责取身份凭据；聊天、模型、额度、活动全部由插件进程发 HTTP 请求。

## 稳定性设计

- **上游错误不伪装**：鉴权失败/签名错误在返回 HTTP 200 之前就以真实状态码抛出，宿主能正确识别账号失效并提示重登，不会再出现"模型回了一句 `[上游错误]` 就算成功"。
- **凭据不被覆盖**：从本机导入的签名三元组原样使用，不用逆向算法重算覆盖。
- **凭据形状合规**：登录成功写入顶层 `key`、落库 `type:"api"`，密钥卡片可移除；旧账号的 `access` 在读路径兼容，刷新时归一为 `key`。
- **错误分层**：网络超时/代理故障不误判为登录失效（保留账号）；只有明确的鉴权文案才标 `signIn:"expired"`；429 带 `Retry-After`，余额不足单独分类，避免网关指数重试挂死。
- **两级超时 + body 读取有界**：首字节 45 秒、流空闲 60 秒、非流式总时长 10 分钟；meta/登录/WSG 的响应体读取纳入同一超时预算与 abort controller——上游回 200 headers 后 body 永久 stall 也会按 504 中断，不会永久占用连接。提前收到 `[DONE]` 或客户端断开时会对上游 `cancel()`，连接正常还池。
- **完成信号保真**：非流式与流式都透传上游 `finish_reason`（`length` 截断 / `content_filter` 不被改写成 `stop`），宿主能识别截断输出。
- **传输随实例**：聊天/额度/登录页的上游传输都由发起实例注入，多实例（GUI + 网关）并发互不接管；模型与额度缓存按账号身份进程级共享，避免重复打上游。
- **模型去重**：服务端目录里的重复模型 id 自动去重。
- **登录页防抢注**：本地登录服务只接受本次页面（一次性 nonce + `Host` 必须是本机回环端口 +（若存在）Origin/Referer 同源）发出的请求，DNS rebinding 被确定性拦下。

## 已知限制

- **不支持图片输入**：上游 `harness/chat/completions` 实测拒绝 OpenAI 形态的 `content` 数组（图片换字符串形态虽通过校验，模型仍答"您没有上传图片"），官方客户端的图片走独立上传流程。因此模型行统一声明 `image:false`，不虚报视觉能力。
- **无自动签到**：本通道没有公开的签到接口；`checkin` 只认流水实证，查不到就报 `inactive` 并说明积分按月自动发放、官网如出现可领活动请手动领取。会员赠送是独立的一次性活动，走卡片按钮领取（见上）。

## 协议

聊天与模型目录：

```
x-ai-sign = "3714" + hex(HMAC-SHA1(secret, text + timestamp))
text = POST:/harness/chat/completions:${ut}:${biz_id}:${req_id}:${body}
```

身份头 `x-u-kps-wg` / `x-u-sign-wg` 的有凭据时原样沿用、无凭据时按公开协议现算。
WSG 通道信封为 `base64(uint16BE(0x3714) || AES-128-CBC(keyIv,keyIv,明文))`。

## 测试

```bash
node --test tests/behavior.test.mjs tests/contract.test.mjs tests/regression.test.mjs
node scripts/check.mjs
```

`tests/contract.test.mjs` 验证清单契约；`tests/regression.test.mjs` 固化错误分类、凭据保护、活动不虚报、超时兜底等回归用例；`tests/behavior.test.mjs` 覆盖登录页（vm DOM 桩）、并发隔离、本机导入夹具等行为测试。全部用注入的 fake 上游/夹具，不需要真实账号。
