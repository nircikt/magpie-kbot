# 更新记录

## 1.1.0

按插件契约做全量自检后的修复批次（实测驱动）。

**功能**
- **工具调用打通**：上游实测完整支持 `tools`/`tool_choice` 并回 `tool_calls` 帧，但此前 `capabilities.toolcall` 写死 `false`，宿主从不发 tools —— 工具能力被静默关闭。现声明为 `true`，并透传 `tools`/`tool_choice`/`parallel_tool_calls`/`temperature`/`top_p` 等生成参数。
- **工具帧不再丢弃**：SSE 解析由「只取 `delta.content`」改为原样 `onFrame` 透传，`tool_calls`、`reasoning` 等帧全部保留；`finish_reason` 不再硬编码 `stop`。
- **多轮工具消息**：`role:"tool"` 的 `tool_call_id`、assistant 的 `tool_calls` 原样转发；content 为空的消息不再被过滤掉。
- **能力声明补全**：`capabilities.output` 补齐 text/image/audio/video/pdf 五类布尔（原来只写 `{text:true}` 会回退 models.dev 投票）；补 `free:false`。

**稳定性 / 契约**
- **`stream` 缺省语义修正**：原来只有显式 `stream:false` 才走非流式，缺省会被当成流式返回 SSE。现在按 OpenAI 语义，只有 `stream:true` 才流式。
- **凭据形状合规（BUG #3）**：登录成功项原来写顶层 `access` + `type:"success"` 在最前，落库成 `type:"oauth"`，密钥卡片没有「移除」入口。现改为顶层 `key`、`type` 最后写；`refresh` 时把旧 `access` 归一为 `key`。
- **未登录给真实 401**：原来返回空 loader，宿主会把请求发到上游并得到莫名 404。
- **错误头补齐**：`errorResponse` 现在带 `X-Magpie-Sign-In` 与 `Retry-After`；429 恒带 `Retry-After`；余额不足类文案单独标 `insufficient_quota`，避免网关指数重试挂死。
- **额度读取不再误杀账号**：读不到额度返 `signIn:"kept"`，只有真实鉴权失败才标 `expired`。
- **两级超时**：首字节 45s（已有）+ 新增 SSE 流空闲看门狗 60s（只由真实数据帧续期，keepalive 不续期）；模型目录与额度请求各 20s 超时。
- **模型目录缓存**：成功 10 分钟、失败 30 秒、并发 inflight 合并（原来永久缓存且无合并）。
- **登录页防抢注**：本地 `/api/*` 只接受本次页面发出的请求（一次性 nonce + 同源校验）。

**测试**：新增 `tests/behavior.test.mjs` 7 项（能力声明、工具帧组装、流式/非流式分流、未登录 401、错误头、tool_calls finish_reason），总计 27 项全绿；`scripts/check.mjs` 51 项全绿。

## 1.0.1

- **token 用量不再恒为 0**：上游 SSE 最后一帧的 `usage` 被丢弃，非流式回包写死 0。现在非流式与流式都透传真实 `prompt_tokens/completion_tokens/total_tokens`（实测 230/1/231）。
- **首字节超时**：上游挂起不再无限等待，默认 45s，失败按 504 返回；用 `Promise.race` 实现，不依赖会被宿主吞掉的 AbortSignal。
- 新增 3 项 usage 回归测试（共 20 项）。

## 1.0.0

重构整合版。修复「一调用模型就显示用不了」的根因，并加入积分活动状态查询。

### 修复

- **上游错误被吞成正文（致命）**：原实现把鉴权/签名/业务错误包成 `[上游错误] …` 作为 assistant 正文、仍返回 HTTP 200，宿主误判"模型回了话"，表现为"用不了"。改为两阶段：先确认上游握手成功，错误以真实状态码（鉴权失败 401 + `signIn:expired`）返回，不再伪装成功。
- **错误分类过窄**：原来只认「签名验证失败 / need login / 登录态」，上游真实文案「鉴权失败，缺失 utdid」识别不了。扩充识别，同时保证网络/代理错误不被误判为登录失效。
- **导入凭据被覆盖**：`wgOf` 原来无条件用逆向算法重算 `kpsWg/signWg/vcode`，覆盖本机导入的真实签名头。改为有真实三元组就原样用。
- **模型目录未去重**：服务端返回重复 id（实测 `qwen3.8-flash` 出现两次），现在按 id 去重。
- **额度成功码过窄**：原来只接受 `code===2000000`，现在兼容 `0/200/2000000` 与缺失。

### 新增

- `auth.checkin(getAuth)` 积分活动状态钩子：只认服务端流水实证（Asia/Shanghai 自然日），查不到返回 `manual` 并引导手动领取，绝不虚报已发放。

### 测试

- 新增 `tests/regression.test.mjs`：错误分类、401+expired、凭据保护、活动不虚报、签名向量、钩子导出共 10 项；合集 17/17 通过，`scripts/check.mjs` 51/51 通过。
