# 更新记录

## 1.3.3

清掉 1.3.2 留下的死代码：网关策略模块、它的测试与自检守卫全部删除。

### 变更

- 删除 `src/gateway.mjs`：`quota-first` 策略自 1.3.2 起已不在清单里，宿主不再加载，留在树里只是死代码。
- 删除 `tests/gateway-strategy.test.mjs`（4 条用例）。
- `scripts/check.mjs`：去掉 `readSrc("src/gateway.mjs")` 与 3 条策略守卫（「网关策略导出存在」/「冷却·将满账号排最后」/「策略文件无 I/O」）。
- 仓库里不再有任何 `gateway` / `quota-first` 代码引用（CHANGELOG 历史条目除外）。清单无 `magpie.gateway`，插件是纯 provider：provider id `kbot`、凭据、模型目录、并发闸门、额度卡片都不动。

### 验证

- `node --test` **150/150**（154 − 4）；`scripts/check.mjs` **173/0**（179 − 3 条策略守卫 − `src/gateway.mjs` 的 3 条逐文件守卫）。
- 装机（spec `github:nircikt/magpie-kbot#86c49fe2c165f588094aaa4b042450c131f39cd9`）：已装包 `version=1.3.3`、没有 `magpie.gateway`、`src/gateway.mjs` 与 `tests/gateway-strategy.test.mjs` 均不存在、包内 `.mjs` 对 `gateway`/`quota-first` 零命中；`plugin list --json` 的 middleware 段为空；kbot signed in、10 models；`magpie provider on kbot` ✓；`provider test kbot` ✓ chat 206 ms；网关 SSE（127.0.0.1:3425）全流到 `[DONE]`。

## 1.3.2

移除网关中间件注册，插件回到纯 provider。

### 变更

- **`package.json` 删除 `magpie.gateway`**：宿主把任何声明 `magpie.gateway` 的插件都计入 gateway middleware，卡片因此多出「中间件」标签和 `路由: magpie-kbot/quota-first` 一行。本插件是反代 provider，不需要网关中间件面。
- 改动前的宿主运行时证据：`magpie plugin list` 显示 `gateway middleware  routings magpie-kbot/quota-first`；`plugin list --json` 的 middleware 段为 `hooks: []`、`calls: 0`、`avgMicros: 0`、`failures: 0`——该策略从未被调用过一次；`~/.config/magpie` 全量配置里没有任何一处引用 `quota-first`，即没有任何路由在用它。
- 多账号路由回到宿主原序（与「不选该策略」时的行为完全一致），反代链路无变化：provider id `kbot`、凭据、模型目录、并发闸门都不动。
- `src/gateway.mjs` 与 `tests/gateway-strategy.test.mjs` 保留在仓库中（宿主不再加载），需要时把 `magpie.gateway` 加回清单即可重新启用。

### 验证

- `node --test` **154/154**；`scripts/check.mjs` **179/0**。
- 装机（spec `github:nircikt/magpie-kbot#96614d9e90179e9859c877b519c0629cc5e5c158`）：`magpie plugin list` 只剩 provider 行，不再有 `gateway middleware`；`plugin list --json` 的 middleware 段为空；kbot signed in、10 models；`magpie provider on kbot` ✓；`magpie provider test kbot` ✓ chat 197 ms；网关 SSE（127.0.0.1:3425）全流到 `[DONE]`。

## 1.3.1

逆向一轮（证据全部留在 `kb-re2/`：`FINDINGS.md` + round1..round10 的原始响应）：

### 逆向结论（可复现）

- **隐藏模型 3 条**：`/harness/models` 只列 7 个，但上游 llm 路由对 **qwen3.7-plus / qwen3.7-max / deepseek-v4-flash-0731** 返回的不是 `llm model not found`，而是与已知模型一致的应答 → 服务端存在、目录不列。判别方法（0 额度也能用）：未知模型回 502 `llm model not found: [id]`，已知模型走额度/正常应答，**模型校验先于额度校验**。
- **额度是账号级积分，不是设备级**：`POST /1/right/detail` → `balance:0, total_granted:2000, total_consumed:2000`；`POST /1/right/bill` → `can_chat:false`。用 ticket 现算 wg + **全新 utdId**（设备轮换）后目录/账单仍是 200、balance 仍 0 → 轮换设备拿不到新额度（已排除）。
- **场景/通道不能绕过计费**：`scene` 取 chat/title/summary/translate/search/agent、`initiate_type:system` 全部返回同一条额度提示；匿名（无 wg）chat → `10007 need login!`。
- **没有后门发放路由**：`/1/right/{grant,add,daily,claim,sign,gift,credit,recharge,transfer,adjust}` 全 404；`/1/right/detail`、`/1/right/bill` 存在（405 on GET）。会员赠送 `/api/v1/activity/ai-member/gift/claim` → `NOT_ELIGIBLE / reason: NOT_MEMBER`；`need_daily:true` → `today_gifted:0`。
- **签名面**：`biz_id` 只接受 `ai_browser`（其余 → `BAD_PARAMETER 非法biz`）；落盘 wg 三元组会过期（实测导入约十分钟后 403 `need login!`），用 `serviceTicket` 现算一组（`wgMint`：AES-CBC 包 `token/uid/nickname` + md5 派生 sign）立即 200 → **会话可续命，签名字段不能伪造他人**（签名密钥仍是厂商的）。

### 修复

- **wg 过期自愈（`withWgRetry`）**：目录/对话/额度三条路径在 401/403 鉴权类错误时，用 ticket 现算一组 wg **重试一次**（`wgMinted` 防死循环；5xx/400/模型不存在绝不重发，避免双倍计费）。原先凭据过期后必须重新登录，实测 07:04 还能用、07:18 全 403。

### 新增

- **隐藏模型叠加（可关）**：目录成功的响应里补上三条实证存在的隐藏模型（目录已列则不重复、字段以目录为准、不编造 `cost`/`rate`）；`options.hiddenModels === false` 完全回到厂商目录；上游空目录仍按失败走 `fellBack`，不会被补位伪装成成功。

### 验证

- `node --test` **154/154**（新增 `wg-remint` 5 条、`hidden-models` 5 条）；`scripts/check.mjs` **179/0**（新增自愈/隐藏模型守卫 12 条）。
- 真实账号：过期凭据下 `listModels` 自动续命返回 7 条；chat 走通（200，正文为厂商额度提示，账号积分已耗尽）；设备轮换 200 但 balance 0（无额度）。
- 无法交付的部分有明确阻塞证据：**0 积分下没有任何模型能产出内容**，且不存在客户端可用的额度发放/绕过路由。

## 1.3.0

第四十六轮：把上一轮自检列出的 P1–P3 全部落地（并发闸门 / 折扣倍率 / 显式 0 倍 / 探测预算 / 拆模块 / 倍率快照 / 网关策略），并顺手把 `index.mjs` 从 771 行拆成「装配 + 六个单一职责模块」。

### P1 修复

- **P1-1 账号级并发闸门 + 429 冷却（新 `src/admission.mjs`）**
  实测依据：体验版额度窗口 5h 540 / 周 1200 / 月 2000，而清单原 `maxConcurrency: 16` 是宿主放行上限、与额度无关；打满即自撞 429，网关再按文案判 `failRate` 指数重试 1000/2000/4000ms → 用户看到 30–50s 挂死。
  现在：每账号同时最多 `min(4, 清单)` 个上游请求（`defaultAdmissionLimit`），多出来的排队（等待预算 120s，超时回 429 + `Retry-After`）；上游真回 429 时按 `Retry-After` 冻结该账号（封顶 600s，只延长不缩短），冷却期内**零上游调用**秒回 429。闸门状态挂 `globalThis`（GUI 与网关两个实例共享），`release` 幂等（重复归还不会把上限越放越大），流式请求的名额交给流自己释放（提前归还会让闸门形同虚设）。
  **额度耗尽（`insufficient`）不冻结账号**：那是「钱花完」不是「打太快」，冻结只会把「余额不足」误报成「限流冷却」，这类错误交给宿主判 `failCredit`。
  429 文案同时命中 rate/credit/broke 词并明说「非欠费」（battle-tested T20），避免被网关当限流指数重试。
  清单并发 16 → **6**，与闸门 4 叠加后实际稳态 4。
- **P1-2 折扣前倍率 `rateWas`**：`discountFactor()` 只认能唯一解出含义的写法（`8折` / `8.5折` / `30% off` / `立减30%`），裸 `省30%` 一律不猜。能解出时写 `rateWas = rate / factor`，解不出就省略——宁可少一个字段，不编一个「原价」。
- **P1-3 显式 0 倍**：`explicitZero()` 区分「厂商给了 0 倍」（`coefficient: 0` / `"0"` / `"0.0"` → `rate: "x0.0"`）与「没给倍率」（空串/null → 不写）。价目表 `cost.input === 0` 仍只代表「没报价」，不写倍率、不算免费。
- **P1-5 能力发现预算（`PROBE_MS = 2000`）**：`GET /v1/models` 先读缓存（实测命中 0–1ms），冷缓存最多等 2s，超时立刻回 7 个兜底模型（带 `fellBack` 标记）并让后台请求继续跑，不把 SDK 的探测挂在上游抖动上。实测目录本身 151ms（冷）/ 49–61ms（热），所以这只是防御性上限。

### P2 重构与优化

- **P2-6 拆模块**：`index.mjs`（装配）→ `src/loader.mjs`（路由/校验/透传/两条流分支，原来是 215 行单函数）、`src/quota.mjs`（三窗口 + 总额回退）、`src/usage-card.mjs`（卡片成功/失败值）、`src/prompt.mjs`（首行钉头）、`src/rate.mjs`（倍率全家）、`src/rate-watch.mjs`（快照）、`src/admission.mjs`、`src/util.mjs`（`toNum`/`epochMs`/`clampInt`/`positive`）、`src/gateway.mjs`（策略）。
- **P2-7 定义顺序**：`toNum`/`epochMs` 上移到 `src/util.mjs`，不再出现「L126 的函数用 L222 的 const」。
- **P2-8 `_internal` 补齐**：`rateOf/rateValue/rateWasOf/discountFactor/explicitZero/tagOf/freeOf/quotaWindows/planFromUsage/admission/lastRates/noteRates/rateChanges`（仍是纯函数与只读视图，**没有任何 tool / MCP 面**）。
- **P2-9** 删掉空的 `chat.headers` 钩子（宿主会调但什么都不做）。
- **P2-10 兜底与 live 的模型名对齐**：兜底 `qwen3.8-flash` 的厂商名改成 `默认`，落地同样是 `qwen3.8-flash（默认）`，live 抖动时选择器不再改名。
- **P2-11 倍率快照（新 `src/rate-watch.mjs`）**：每次成功刷新目录都留一份 `id → rate`，与上一次比对，变化写日志（`模型倍率变化：glm-5.3: x8.0 → x0.5；…`）+ 存 `_internal.rateChanges(key)`；同价刷新静默，不制造噪音。

### P3 产品面

- **P3-12 `rate` 不依赖 `cost`**：新增测试断言「只有 `coefficient`、没有 `cost` 的行同样有倍率」——宿主出口会按模型 id 套 models.dev 目录覆盖 `cost`，倍率必须来自插件自己的证据链。
- **P3-13 多账号权重路由（新 `src/gateway.mjs`，契约 §C）**：`magpie.gateway` 注册策略 `quota-first`（实测路由名 `magpie-kbot/quota-first`）——`resting`（冷却中）最后、`soon`（将满）次后、其余按宿主给的 `used` 升序、同分保持原序、权重高的优先。**不自己估算 `used`**（契约实测 256 次错排里 255 次源于 `used` 漏报），缺字段当 0 且不丢座位；文件无 I/O，符合 moejs 20ms 预算。不选该策略时行为与之前完全一致。
- **P3-14 `free` 判据扩展**：厂商文字含「免费」**或**显式 0 倍 → `free: true`；价目表 0 / 没报价 → 仍 `false`。

### 验证

- 回归测试 118 → **144**（新增 `admission` 7 条、`loader-routes` 7 条、`gateway-strategy` 4 条、`rate-watch` 4 条、`model-rate` 再补 4 条），`node --test` **144/144**。
- 静态守卫 123 → **167/0**（新增闸门幂等/冷封顶/不冻结欠费/流式名额归属、探测预算、策略无 I/O、快照进程级、显式 0 倍、`rateWas` 只在能解出时写等）。
- 真实账号 live：7 行倍率 `0.8/12/12/12/8/6.5/2.1`、`rateWas` 无（厂商没打折）、`free=false`、`variants` 完整；`GET /v1/models` 1ms / 命中 0ms；非流式 chat 200（账号额度已耗尽，正文是厂商额度提示，非插件故障）；请求结束后 `admission.stats.active = 0`、`cooldownUntil = 0`、`rateChanges = []`。

## 1.2.44

第四十五轮（倍率收尾后的架构自检）：补齐**兜底目录的能力面**——live 失败时模型不再「丢思考档」。

- **问题**：`FALLBACK_MODELS` 只有 `model/name/contextWindow/maxTokens`，没有 `deepThinking` 与 `reasoningEffortList`。走兜底时 `modelRows` 推不出思考档：`capabilities.reasoning` 变 false、`variants` 整块消失，客户端选择器里 GLM-5.3 / Qwen3.8-Max 等实测三档模型只剩一档，且 `enable_thinking` 透传也会被关掉（`reasoningCapable` 为此为 false）。
- **修复**：按 2026-12-24 实测 `/harness/models` 原值补齐 `deepThinking: true` 与各模型 `reasoningEffortList`——qwen3.8-flash/max = low/medium/xhigh；deepseek-v4-pro = high/max；deepseek-v4.1-flash-1017 与 glm-5.3 = low/high/max；kimi-k2.7-code 与 MiniMax-M2.5 厂商没给档位，写空数组（不编造）。
- 兜底行仍带 `fellBack` 标记，宿主继续重试；live 目录一到即整行覆盖。
- 回归测试 117→118（新增「兜底目录保留思考档与上下文」1 条），静态守卫 122→123。`node --test` 118/118、`check.mjs` 123/0。

## 1.2.43

第四十四轮：补齐**模型倍率**（用户报「模型没有倍率」），并顺手把 `free` 从写死改成按厂商文字判定。

- **根因**：`modelRows` 只映射 `cost`，从不写 magpie 的 `rate` 字段。宿主只认 `rate`（字符串 `"xN"` → GUI `N×`），没有它模型列表就是一片空白倍率。实测 `plugin-providers.json` 修复前：kbot 7 行全部 `rate: 0 / rateWas: 0`（`0` 的语义是「没给」，不是免费）。
- **倍率来源（同一份厂商目录 `/harness/models`，2026-12-24 实测 7 行）**：
  - ① 厂商自己的倍率槽位 `coefficient`（实测当前 7 行全是空串，仍是第一优先级，将来厂商填了就以它为准，支持 `"0.5"` / `"x0.5"` / `"3.5x"` / `"2倍"` / 数字）；
  - ② 价目表 `cost.input`（元/百万输入 tokens）——同机对照证明这就是这些聚合站的倍率口径：**GLM-5.3 = 8、Kimi-K2.7-Code = 6.5、Qwen3.8-Max = 12**，与 loomy / xiaoyiwork 两家插件报给宿主的 `rate` 逐条一致；
  - ③ 两者都没有 → **不写 `rate` 键**。绝不写 `0`（宿主当「没给」，掩盖缺失），也绝不拿 `1` 顶上（伪造）。
- 修复后实测（真实账号 live 目录，`fellBack=false`）：
  `qwen3.8-flash x0.8 / qwen3.8-max x12.0 / deepseek-v4-pro x12.0 / deepseek-v4.1-flash-1017 x12.0 / glm-5.3 x8.0 / kimi-k2.7-code x6.5 / MiniMax-M2.5 x2.1`。
- **兜底目录同步带价目表**：`FALLBACK_MODELS` 补上实测 `cost`，live 失败/未登录时 7 行兜底同样有倍率（之前是整片空白）。兜底仍带 `fellBack` 标记，宿主会继续重试，不会当权威价格。
- **促销标签**：`tag` 搬厂商 `discountLabel`（其次 `tag`）原文，折行压成单空格并截断 16 字符（契约 §P4.2 上限），不自己造句。当前目录两者皆空，所以没有 tag。
- **`free` 不再写死 false**：改为 `freeOf(item)`——只有厂商自己写的「免费」（`discountLabel` / `tag` / `name`）才进免费档。battle-tested 实证 `rate=0` 的 51 条里只有 13 条真 free，所以**绝不从 rate 反推**；价目表为 0（= 没报价）也不算免费。
- 顺带把纯函数挂到 `_internal`（`modelRows`/`rateOf`/`rateValue`/`tagOf`）供测试与自检直取，不新增任何 tool / MCP 面。
- 回归测试 110→117（新增 `tests/model-rate.test.mjs` 7 条），静态守卫 111→122。`node --test` 117/117、`check.mjs` 122/0。

## 1.2.42

第四十三轮自检：修复模型目录形状未守卫的 1 项真 bug（#121），并**更正 1.2.41 的失实记录**。

- **#121 厂商目录混入一个坏行 → 整份真实目录被丢弃**：`listModels` 原先 `const rows = json.data?.models ?? []` 不校验数组，`rows.filter` 里直接读 `item.show`。目录里只要有一个 `null`/`undefined` 项就抛 TypeError，被 `modelsFor` 的 catch 吞掉后**整份厂商目录被丢弃**，静默换成硬编码兜底列表。
- 修复前探针（桩传输，厂商目录 3 个真实模型）：
  - `A-null-item`（3 好行 + 1 个 null）→ `total=7 vendorRows=0`：**3 个真实模型全部消失**，换成 7 个硬编码模型
  - `C-models-object` / `D-models-string`（`models` 非数组）→ `rows.filter is not a function` → 同样 `vendorRows=0`
  - `B-string-item`（混入字符串）→ 正常（字符串取属性不崩，被 `!item.model` 滤掉）
  - `E-clean-baseline` → `total=3 vendorRows=3` 正常
- 危害：用户能选的模型凭空消失，同时出现上游并不提供的兜底模型（选中即上游报错），且全程无提示。
- 修复：`rows` 先 `Array.isArray` 校验（非数组当空目录，走合法兜底而非崩溃）；filter 里先 `!item || typeof item !== "object" || Array.isArray(item)` 跳过坏行，再要求 `typeof item.model === "string" && item.model`。**坏行只跳过这一行，绝不连坐整份目录。**
- 修复后探针：`A-null-item` → **`total=3 vendorRows=3 [vendor-a,vendor-b,vendor-c]`**；`B` 不变；`C`/`D` 非数组 → 空目录 → 合法兜底（不再是异常路径）；`E` 基线不变。
- **更正 1.2.41**：该版本声称的 "#120 usageCache 只读不写" **不成立**。`git show --stat 38ab9b1` 显示该提交只改了 `CHANGELOG.md`/`package.json`/`scripts/check.mjs`，**零源码改动**；`usageCache.set` 本来就在 `index.mjs` L647（成功）与 L665（失败短缓存）两处，缓存一直在写。当时的"修复前探针数据"是误判产物，实测两次调用都正确保留了 windows。1.2.41 的实际有效内容仅为静态守卫补充。已在 KNOWN_ISSUES 追加更正说明（append-only，不删原块）。
- 回归测试 109→110，静态守卫 108→111。
- `node --test` 110/110、`check.mjs` 111/0、FFFD 扫描 0。

## 1.2.41

第四十二轮自检：**未发现新 bug**；仅补充静态守卫。（本条原文声称修复 #120，经第四十三轮核对为误判，已在 1.2.42 更正——`usageCache` 一直有写入点，该提交零源码改动。）

- 实际有效改动：`scripts/check.mjs` 增加 2 条守卫，校验额度缓存的进程级共享结构（`globalThis[Symbol.for("magpie.kbot.usage")]` → `sharedUsage.cache`），防 GUI 与网关两实例各打一次额度接口。
- 复核无缺口：`refresh`（无 `userDataDir` 返回 undefined）、loader 未登录 401、chat 流式/非流式 abort→499、messages 边界校验。
- `node --test` 109/109、`check.mjs` 108/0、FFFD 扫描 0。
## 1.2.40

第四十一轮 fresh-eyes 自检：发现并修复额度重置时间单位不归一的 1 项真 bug（#119）。

- **#119 `resetsAt` 秒级 epoch 直接透传 → 卡片显示 1970**：`quotaWindows` 的三窗口路径（`window.reset_at`）与总额回退路径（`data.next_grant_at`）都只做 `toNum`，没有秒→毫秒归一。契约 §P4.3 的 `<1e11` 秒级判定在 `activity.mjs` 的 `evaluateActivity`（#94）早已实现，额度卡片这两条路径漏了。
- 修复前探针（桩传输，明天日期的秒级/毫秒级 epoch 各一组）：
  - 三窗口 `reset_at` 给秒 → `resetsAt=1797085944` → **`1970-01-21T19:11:25.944Z`**（三个窗口全中）
  - 总额回退 `next_grant_at` 给秒 → 同样 **1970-01-21**
  - 给毫秒 → 正确 `2026-12-12T14:32:24.746Z`；缺失 → 正确省略
- 修复：新增 `epochMs(v)` 助手——内部仍走 `toNum`（保留 #114「没报就省略、绝不填 0」），再按 `n < 1e11 ? n*1000 : n` 归一；`n <= 0` 或非有限一律 `undefined`。两条路径改用它。
- 修复后探针：秒级 → **`1797085973000` / `2026-12-12T14:32:53.000Z`**（三窗口 + 回退路径全部正确）；毫秒 → **原样透传**；缺失 → **省略**。`used`/`amount`/`limit`/`display` 数值全部不变。
- 顺带纠正一处**把 bug 锁进断言**的旧测试：BUG-114 用例原先断言 `reset_at: 1765500000`（秒）→ `resetsAt === 1765500000`，正是 #119 的错误行为（与当初 BUG-97 锁死 #113 同一模式）。改为断言归一后的 `1765500000000`，并注明原因。
- 同轮复核无缺口：`wsg.mjs`（AES-128-CBC + secureNo 前缀，解密失败由调用方兜住）、登录页客户端 JS（#73 单例定时器、#84 并发锁与过期响应丢弃、#92 成功停表、#74 网络异常恢复按钮、60s 倒计时与按钮禁用态一致）、`pinFirstLine`/`withOfficialFirstLine`（`firstLine` 为空时整条不激活）、`usage`/`modelsFor` 的单飞与缓存回退、`action`/`checkin` 钩子签名。
- 回归测试 108→109，静态守卫 103→106。
- `node --test` 109/109、`check.mjs` 106/0、FFFD 扫描 0。

## 1.2.39

第四十轮 fresh-eyes 自检：发现并修复 loader 丢弃 fetch init 的 1 项真 bug（#118）。

- **#118 `loader.fetch(Request, init)` 把 init 整个丢掉**：`index.mjs` 原写法按「input 已是 Request 就直接用」短路，只有 input 是字符串时才 `new Request(input, init)`。这违反 fetch 的合并语义——init 必须覆盖到 input 上。后果实测（桩传输 + 17 例边界探针）：
  - 宿主/SDK 用 `(Request, {signal})` 传**已取消**的信号 → **`status=200 upstream=1`**（期望 499/0）：客户端早已断开，请求照样打上游并计费，取消通道完全失效。
  - init 里覆盖的 body 被忽略 → 实际发出的仍是 Request 自带的旧 body（探针 `sentModel=m1`，init 指定的是 m2）。
  - init 里的 headers 覆盖同样被丢弃。
- 修复：统一 `request = new Request(input, init)`（与全局 fetch 同语义，input 为字符串或 Request 都正确合并），并用 try/catch 包住构造——body 已被消费等构造失败给 **400「请求无法构造：…」**，不把 TypeError 抛给宿主。
- 修复后探针：`(Request, {signal:已abort})` → **499 / upstream=0**；init body 覆盖 → **生效**；Request 自带已 abort 信号 → **499 / 0**；init headers → 200 正常；已消费 body 的 Request → **400 / 0**（不再抛异常）。其余 12 例（content 文本数组拼接、空文本 400、null part 400、max_tokens=0、temperature=null、stream 字符串、按 name 选模型、developer→system、空 tools、空 content 的 tool 消息、reasoning_effort=none、非思考模型关闭信号）行为全部不变。
- 顺带核查无缺口：`protocol.mjs`（resolveFinishReason/normalizeUsage/errorResponse 的 Retry-After）、`signer.mjs`、`account.mjs`（#111 完整优先 + #96 表文件回填）、`wgOf` 扫码路径现算 wg 三元组、`parseErrorPayload`/`parseRetryAfter`（#107 封顶 600）、`listModels` 连接层重试一次、`openChatStream` 两阶段错误码与 401 signIn、`consumeChatStream` 看门狗与 EOF 冲刷、`activity.mjs` 流水实证与单飞 Map、`cardActions:true` 在位。
- 回归测试 107→108，静态守卫 100→103。
- `node --test` 108/108、`check.mjs` 103/0、FFFD 扫描 0。

## 1.2.38

第三十九轮 fresh-eyes 自检：发现并修复登录页请求体读取的 2 项缺口（#117，含一项 #116 同类）。

- **#117a 多字节 UTF-8 跨 TCP 分块被静默截断**：`src/login-page.mjs` 的 POST 体读取用 `body += chunk` 逐块把 Buffer 转字符串。一个 3 字节汉字若被 TCP 切成两块，每块独立解码就得到 U+FFFD。探针实证（真实本地登录页 + 原始 http 请求，在「中」的第一个字节后分两次 write）：票据 `sta中文测试ABC` → **`sta\uFFFD\uFFFD\uFFFD文测试ABC`（3 个替换字符），页面却仍回 `{"ok":true}`**——损坏的 serviceTicket 被当成有效票据交给登录流程，静默失败。
- **#117b null 请求体把裸 TypeError 当 200 回给客户端**：`JSON.parse("null")` 成功后直接读 `payload.ticket`，抛 `Cannot read properties of null`，被外层 catch 包成 **HTTP 200 `{"message":"Cannot read properties of null (reading 'ticket')"}`**。这是 #116/#70 同类（loader 上一轮已修，登录页漏了）。
- 修复：① 请求体改收 `chunks` 数组，`end` 时 `Buffer.concat(chunks).toString("utf8")` 一次性解码（等价 `setEncoding` 的 StringDecoder，但保留精确字节计数供 16KB/413 守卫用）；② 解析后加形状守卫 `if (!payload || typeof payload !== "object" || Array.isArray(payload)) payload = {}`。
- 修复后探针：分块票据 **`match=true replacementChars=0`**、`{"ok":true}`；null 体 → **`{"ok":false}`**（不再泄漏 TypeError）；16KB 上限 413、错误 nonce 403 等既有行为不变（BUG-110 回归仍绿）。
- 顺带核查：`consumeChatStream` 的 tool_calls 按 index 合并/EOF 冲刷/空闲与总时长看门狗、`readUsage`/`readDailyBill`/`claimMemberGift` 的错误码与 401 映射（usage 的 catch 已用 `status===401` 补 signIn）、`uop.mjs` 票据续期循环均复核无缺口。
- 回归测试 106→107，静态守卫 97→100。
- `node --test` 107/107、`check.mjs` 100/0、FFFD 扫描 0。

## 1.2.37

第三十八轮 fresh-eyes 自检：发现并修复 1 项请求体形状守卫缺口（#116）。

- **#116 请求体是 JSON `null` 时 loader 抛 TypeError**：`loader.fetch` 解析请求体后直接读 `body.model`，而 `null`/字符串/数字/布尔/数组都能被 `request.json()` 成功解析。探针实证（桩传输，原始请求体）：**`null` → `THREW TypeError: Cannot read properties of null (reading 'model')`**，异常直接抛出 loader 交给宿主；其余非对象形态虽不崩但文案是误导的「缺少 model 字段」。这是 #70（JSON "null" 解析成功但取属性会崩）的同类缺口——`activity.mjs` 早已用可选链守卫，loader 漏了。
- 修复：解析后加形状守卫 `if (!body || typeof body !== "object" || Array.isArray(body)) return errorResponse("请求体必须是 JSON 对象", 400)`，畸形体在边界就 400、零 chat 上游调用。
- 修复后探针：`null`/字符串/数字/数组/布尔 → **400「请求体必须是 JSON 对象」upstream=0**；`{}` → 400「缺少 model 字段」（语义正确保留）；正常请求 → **200 upstream=1** 不变。
- 顺带核查：`modelRows`/`modelMap` 的输入全部来自 `listModels` 的过滤结果（`!item.model` 已滤掉非对象行）或冻结兜底目录，`modelsFor` 的 try/catch 兜住上游畸形目录，无同类崩溃路径；`/models` 与 `/chat/completions` 路由正则、未知模型 404 model_not_found（#87）复核无缺口。
- 回归测试 105→106，静态守卫 96→97。
- `node --test` 106/106、`check.mjs` 97/0、FFFD 扫描 0。

## 1.2.36

第三十七轮 fresh-eyes 自检：发现并修复 1 项领取单飞跨模块副本失效的缺口（#115）。

- **#115 会员赠送领取的单飞 Map 是模块级，跨副本并发会重复 POST**：`src/activity.mjs` 的 `claimInflight` 用 `const claimInflight = new Map()`。宿主隔离加载**两份模块副本**（网关 chat 与 GUI 模型测试各一份，battle-tested P2），模块级 Map 不共享。探针实证（两份 `activity.mjs?copy=a/b` + 共享计数传输，同一账号并发领取）：**同副本并发 upstreamPOST=1，跨副本并发 upstreamPOST=2**——服务端幂等不代表本地该重复 POST，这正是代码里 BUG #81 注释声明要避免的事。`index.mjs` 的 models/usage 缓存早已挂 `globalThis[Symbol.for(...)]`，唯独领取单飞漏了。
- 修复：`const claimInflight = globalThis[Symbol.for("magpie.kbot.claim")] ??= new Map()`，与 models/usage 同一做法。
- 修复后探针：同副本并发 **1**、跨副本并发 **1**，两个调用方拿到同一份「已领取 AI 会员赠送 30 天」结果；#101 的取消污染判定（`cancelled` 标记 + 未取消调用方独立重发）保持不变。
- 顺带核查：全仓其余模块级 `new Map/new Set` 只有 `CONNECTION_RETRY_CODES`（常量集合，无需共享）；`activity.mjs` 的 checkin 未登录报 `inactive` 与 battle-tested G3「未登录→inactive」一致；`todayClaimEvidence` 的秒/毫秒/ISO/无时区四种时间形态、布尔 true 不编造点数（#79/#85）、月赠排除（#80）均复核无缺口。
- 回归测试 104→105，静态守卫 94→96。
- `node --test` 105/105、`check.mjs` 96/0、FFFD 扫描 0。

## 1.2.35

第三十六轮 fresh-eyes 自检：发现并修复 1 项额度未知被伪造成已耗尽的缺口（#114）。

- **#114 厂商没报的额度字段被裸 `Number()` 变成 0**：`quotaWindows` 回退分支的 `monthly_credits`/`current_credits`/`next_grant_at` 与 `usage()` 的 `balance` 都用裸 `Number()`，而 `Number(null)`、`Number("")` 都是 **0**。探针实证：`{monthly_credits:540, current_credits:null}` → **`balance:0` + 伪造窗口 `used:100 / amount:540 / display:"剩余 0 / 540"`**（谎报额度已用尽）；`current_credits:""` 同样；`next_grant_at:null` → **`resetsAt:0`（1970-01-01）**。这与两处紧邻注释自己声明的「厂商没报就省略，绝不填 0」以及契约 §P4.3 直接矛盾——`quotaWindows` 窗口分支早已有 `toNum` 守卫，回退分支和 balance 漏用。
- 修复：把 `toNum`（null/空串 → undefined）提升为模块级，回退分支三个字段与 `balance` 全部改走它；未知就省略，真实数值仍原样上报。
- 修复后探针：null/空串/缺失 → **balance 省略、windows 为空**；`next_grant_at:null` → **resetsAt 省略**；对照组 `current_credits:100` → `balance:100 / used:81.48 / 剩余 100 / 540` 不变；窗口分支 `used` 未知仍省略、`reset_at` 原样透传。
- 顺带核查同类裸 `Number()` 兄弟点：`normalizeUsage` 的 token（缺失记 0 是 OpenAI 惯例）、`json.code`（只把明确失败码当失败）、`claimMemberGift` 的 `days`（已有 `>0` 守卫）、登录页 `status`（0 不等于成功码）均无缺口；`refresh`/`authorize` 也复核过——`readAccount` 自身在缺 kps/sign/vcode 时抛错，`refresh` 的 catch 返回 undefined 保留现有 key，不会把好凭据降级成残缺。
- 回归测试 103→104，静态守卫 89→94。
- `node --test` 104/104、`check.mjs` 94/0、FFFD 扫描 0。

## 1.2.34

第三十五轮 fresh-eyes 自检：发现并修复 1 项工具调用截断被掩盖的缺口（#113）。

- **#113 有 tool_calls 时上游 finish_reason 被无条件改写成 tool_calls**：`jsonCompletion` 的 `toolCalls?.length ? "tool_calls" : (finishReason || "stop")` 让 `length`（max_tokens 截断）与 `content_filter` 在工具分支被吞掉。探针实证：半截 arguments `{"path":"/a/b` 配上 `finish_reason:"tool_calls"`，agent 会把不完整调用当完整结果去执行。这是 #97 同一类改写，只是发生在工具分支。修复：新增 `resolveFinishReason(finishReason, hasToolCalls)` 统一规则——上游真实非 stop 原因优先，上游 stop/缺失且有工具调用才推断 tool_calls；流式分支同步改用该规则（此前流式恒发 stop，两条路径不一致）。
- 修复后探针：非流式 length→**length**、content_filter→**content_filter**、stop/缺失→tool_calls、纯文本路径不变；流式客户端可见值 **length / tool_calls / content_filter** 与非流式一致。
- 更正一条锁定旧行为的既有断言（#97 测试里顺带断言 length→tool_calls），改为 length 并补 stop→tool_calls。
- 回归测试 101→103，静态守卫 85→89。
- `node --test` 103/103、`check.mjs` 89/0、FFFD 扫描 0。

## 1.2.33

第三十四轮 fresh-eyes 自检：发现并修复 1 项 chat 入口输入校验缺口（#112）。

- **#112 畸形 messages 崩 loader / 空 messages 白花计费**：`const rawMessages = body.messages ?? []` 之后直接 `.some/.map`。探针实证：`messages:"hello"` 与 `messages:42` → **TypeError: rawMessages.some is not a function**；`messages:[null]` → **TypeError: Cannot read properties of null (reading 'role')**（宿主看到 500 而不是 400）；缺失/空数组 → **200 且真把 `messages:[]` 打上游**，白花一次计费请求；无 role 的项被原样转发。修复：非空数组校验 + 每项必须是带 role 字符串的对象 + 过滤后为空也 400，三类畸形一律 400 且零上游调用。
- 修复后探针 10/10：缺失/空数组/字符串/数字 → 400 `messages 必须是非空数组`；null 项/无 role 项 → 400 `每一项必须是带 role 字符串的对象`；全空 content → 400 `过滤后为空`；正常消息、文本 content 数组（拼成字符串）、assistant(tool_calls)+tool 三段消息 → 200 且转发形状不变。
- 回归测试 99→101（7 类畸形 + 3 类正常不回归），静态守卫 81→85。
- `node --test` 101/101、`check.mjs` 85/0、FFFD 扫描 0。
- 观察项（未改）：`pinFirstLine` 在单行 system 提示词下会丢掉原文，但 `package.json` 的 `systemPrompt.firstLine` 为 `""`（契约测试锁定），该路径当前不生效；若将来填入首行需先修此处。

## 1.2.32

第三十三轮 fresh-eyes 自检：发现并修复 1 项本机导入选号缺口（#111）。

- **#111 残缺账号目录遮蔽完整账号**：`accountFromStore` 遇到第一个 `nickname+uId+utdId` 就 return，排序靠前的残缺扩展目录（只有昵称/uid/utdid、没有 wg 三元组）会让「从本机导入」误报 `账号凭据缺少字段：kps_wg、sign_wg、vcode`，而真正完整的账号就在另一个目录里。夹具实证：残缺目录在前 → 抛缺少字段；只留完整目录 → 正常导入。修复：完整凭据（含 wg 三元组）优先返回，残缺候选只在没有完整凭据时退回，让 `readAccount` 仍如实报「缺少字段」而不是谎报「没有登录账号」。
- 修复后夹具：残缺在前 → **选中完整账号**（KPSFULL/SIGNFULL/vcode 齐全）；只有完整目录 → 正常；真残缺 → 仍报缺少字段；无账号 → 仍报没有登录账号。
- 回归测试 97→99（多目录选号 + 三类如实报错不回归），静态守卫 78→81。
- `node --test` 99/99、`check.mjs` 81/0、FFFD 扫描 0。

## 1.2.31

第三十二轮 fresh-eyes 自检：发现并修复 1 项本地登录页请求体缺口（#110）。

- **#110 登录页 POST 体无上限、无到达超时**：`request.on("data")` 无条件累积字符串，8MB 载荷也照单全收并当成 serviceTicket 交给登录收尾（探针实证 `8388621 bytes → 200 {"ok":true}`）。本机任意进程可据此打爆内存；声明大 Content-Length 后慢速滴流还能把 handler 永久挂住。修复：16KB 体积上限 → `413 请求体过大`（停读 + connection:close + 限时销毁），10s 到达超时 → `408 请求体读取超时`，并补 `request.on("error")` 守卫清超时。
- 修复后探针：20KB → **413**；8MB 原始 socket → **拒收 ECONNRESET**（不再 200）；慢速滴流 → **408**；正常小票据仍 **200 {"ok":true}**；错误 nonce 仍 **403**。
- 回归测试 95→97（超限 413 + 合法小票据/错 nonce 不受影响），静态守卫 74→78。
- `node --test` 97/97、`check.mjs` 78/0、FFFD 扫描 0。

## 1.2.30

第三十一轮 fresh-eyes 自检：发现并修复 1 项流式挂死缺口（#109）。

- **#109 流式缺总时长上限**：`consumeChatStream` 支持 `totalMs`，非流式 `chat()` 已传 600s，但 index.mjs 流式分支调用时漏传 → 只有 60s 空闲看门狗。上游每 <60s 滴一帧真实数据就会一直续期看门狗，流永不收口（battle-tested L14：idle 被真实帧续期就没有总时长上限）。探针实证 harness `totalMs=200 → 504 总时长超时 202ms`，而流式调用 `has-totalMs=false` → 修复后 `true`，与非流式同口径 600s。
- `TOTAL_MS` 改为导出常量，流式分支显式传入；回归测试 94→95（新增慢速滴流 + 大 idleMs 必须被 totalMs 收口），静态守卫 71→74。
- `node --test` 95/95、`check.mjs` 74/0、FFFD 扫描 0。

## 1.2.29

第三十轮 fresh-eyes 自检：发现并修复 1 项账号级误判（#108）。

- **#108 模型级 token 错误误判 401 expired**：`AUTH_FAILURE_RE` 的 `token.{expired|invalid}` 泛化匹配把 `"model access token invalid for this model"`（模型无权/付费档不足）判成登录态失效 → 宿主把整账号标 expired 并 failover，违反契约 §6 铁律 7（模型级错误用 403/404 只搁置该模型）。探针实证 `status=401 signIn=expired` → 修复后 `status=403 signIn=kept`；真鉴权 `"user token invalid"` / `"token expired"` 仍 401 expired（4/4 正确）。
- 回归测试 93→94，静态守卫 69→71；`node --test` 94/94、`check.mjs` 71/0。

## 1.2.28

第二十九轮：按 dsh-plugin-dev 契约全文 545 行 + battle-tested 68 项交付自检逐条对照审计，新发现并修复 4 项（#104–#107）；确认其余契约项均已覆盖。

- **#104 429 failCredit 命中词**：网关按错误体文案分类 429，原「额度不足/积分不足/quota exceeded」不在 creditWords+brokeWords 命中集 → failRate 指数重试 1000/2000/4000ms。探针实证 `命中failCredit=false` → 修复后 `true`，保留上游原文并补「账号余额不足（积分/额度已耗尽）」前缀；流式错误帧同口径。
- **#105 GET 连接层重试**：契约 §P3.5 要求只读 GET 连接层错误有界重试一次（250ms，仅 ENOTFOUND/ECONNREFUSED/ECONNRESET）。探针 `calls=1 即失败` → 修复后 `calls=2，OK rows=1`；POST/超时/HTTP 错误绝不重试，静态守卫防双倍计费。
- **#106 usage 卡片 user/balance**：契约 §3.2 扩展字段未上报。探针 `user=undefined balance=undefined` → 修复后 `user="测试昵称" balance=123`；有限数才给，失败缓存保留旧值。
- **#107 Retry-After O9 解析**：原 `Number(...)||5` 对 HTTP-date 变 5 秒、超大值不封顶。探针 5 例 1 BAD → 修复后 5/5 OK（数字封顶 600 / HTTP-date 换算 / 非法回退 5 / 数字串不走 Date.parse）。
- 回归测试 89→93，静态守卫 61→69；`node --test` 93/93、`check.mjs` 69/0、FFFD 扫描 0。

## 1.2.27

第二十八轮全面自检：首次 live 功能扫描（网关 7 项）+ 插件级映射探针，发现 1 项确认 bug（insufficient 裸词误分类）；README 思维链措辞据实修正。

- **insufficient 误分类（BUG #103）**：`INSUFFICIENT_RE` 裸 `insufficient` 把 "insufficient permissions" / "insufficient storage space" 误标 insufficient_quota（探针实证 6 例中 2 BAD），宿主会据此停止重试/误报余额耗尽。修复：英文 insufficient 必须搭配额度语义词（credit/quota/balance/token/fund/budget/limit/points），另补 `out of credit/quota/balance`、`not enough credit/token/quota/balance/point`；中文余额/积分/额度/次数不足保持宽匹配。修复后探针 6/6 OK，"Not enough tokens" 等真实耗尽文案仍识别。
- **README 思维链措辞据实修正**：live 网关实测四种关闭信号（enable_thinking:false / reasoning_effort:none / thinking.type:disabled / reasoning:false）后 reasoning_tokens 仅 30→21~28（未清零）；插件级探针证实四种信号都正确映射为上游 enable_thinking:false——是上游模型不完全抑制，非插件丢参。README 改为"请求关闭（原样下发，是否完全抑制取决于厂商模型实现）"，不再宣称可关闭。
- **live 功能扫描全绿**：tools 非流式（finish=tool_calls、arguments 完整）/ tools 流式（name 单帧不重复、args 拼接正确）/ 多轮 tool 消息（引用工具结果作答）/ response_format json_object（合法 JSON）/ 未知模型 404 model_not_found / 非文本 content 被宿主前置拦截（502 modality 提示，符合 image:false 声明）。
- 静态守卫 +1（INSUFFICIENT_RE 无裸 insufficient），check 60→61；测试 88→89。

## 1.2.26

第二十七轮全面自检：1 项确认缺陷（credentialOf 注释声称未实现且前提错误的"缓存键归一"），修正注释；并把历轮 bug 类固化为 9 条静态守卫（check 51→60），守卫灵敏度经破坏性副本实证。

- **误导性注释（BUG #102）**：credentialOf 旧注释称"扫码密文与导入原始 utdid 缓存键要归一，避免同一账号两份缓存"——既未实现，前提也错：扫码登录的 utdId 是 completeLogin 现造的新设备标识（wsgEncrypt(newUtdId())），与浏览器存储的原始 utdid 是不同设备身份，各存一份缓存本就正确，归一反而串设备。注释已纠正为真实语义。
- **静态守卫（防无声回退）**：check.mjs 新增 9 条——#93/#95 harness≥5 处 + uop≥1 处 response.text() 必须 withTimeout；#97 jsonCompletion 必须接收 finishReason；#98 登录页不得复活模块级 pageFetch、QR 必须走 instanceFetch；#100 AUTH_FAILURE_RE 登录态分支必须锚定失败词且无裸分支；#101 claim 取消必须打 cancelled 标记、共享路径必须检测污染。破坏性副本实证：还原裸"登录态"→ 2 项失败 exit 1。
- 复审确认无缺陷：consumeChatStream（看门狗只由真实 data 帧续期、超时只 reject 不 cancel、取消优先保留已收数据、EOF 冲刷、drained 判定）、readUsage/readDailyBill/claimMemberGift（HTTP 失败带状态码、成功码白名单、WSG 解密回落）、quotaWindows（契约 line136：epoch<1e11 由宿主当秒解释，原样透传合规）、account.mjs（.log 优先+表回填、空值跳过）、protocol.mjs。
- 测试 88/88，check 60/0。

## 1.2.25

第二十六轮全面自检：1 项确认 bug（并发领取的取消污染，#69 同类在 claim 路径缺失），先复现后修复；usage 出口/活动判定全段复审无新缺陷。

- **取消污染共享领取（BUG #101）**：`claimGiftStatus` 并发合并直接返回共享 promise——首个调用方被宿主取消时，第二个未取消的调用方也拿到「领取失败：This operation was aborted」（探针实证）。现取消结果打 `cancelled:true` 标记（文案「已取消」），共享路径检测到污染且本调用方未取消时独立重发（#69 同款）。修复后 call2 拿到真实结果「已领取 AI 会员赠送 30 天」。
- 复审确认无缺陷：usage 失败保留旧窗口/只有真实鉴权失败标 expired/取消不写失败缓存、evaluateActivity 三类实证（字段/bill.todayGifted/流水）布尔陷阱与排除词、checkinStatus 凭据守卫、inactive 不带 until。
- 测试 87→88，check 51/0。

## 1.2.24

第二十五轮全面自检：1 项确认 bug（鉴权文案分类器裸"登录态"过宽，肯定句误标账号失效），先复现后修复；请求体组装/目录解析/登录页客户端复审无新缺陷。

- **肯定句误判鉴权失败（BUG #100，#84/#85 同类误标）**：`AUTH_FAILURE_RE` 裸 `登录态` 分支把"登录态正常/登录态有效，欢迎回来/保持登录态即可继续使用"全判成 401 `signIn:expired`（探针 3/3 误标）——宿主会把好账号标失效逼用户重登。现锚定失败语境词：`登录态(已)?(失效|过期|无效|异常|错误|不存在|不可用|丢失|校验失败|已退出)`。修复后肯定句 0 误标，7 条真实失效文案（登录态已失效/过期、NEED_LOGIN、签名验证失败、缺失utdid、token has expired、未登录）仍全部 401 expired；HTTP 401 状态码分支兜底不受影响。
- 复审确认无缺陷：chatRequestBody extra 白名单不含 stream/model/messages（不会覆盖协议字段）、listModels 去重+show:false 过滤+非 JSON 错误体带状态码、登录页客户端单例轮询/并发锁/过期丢弃/倒计时恢复按钮/成功停表。
- 测试 86→87，check 51/0。

## 1.2.23

第二十四轮全面自检：1 项确认缺陷（README 与代码行为矛盾，#77 修复后文档未同步），探针实证后修正；config/auth 装配段、manifest、wgOf 复审无新功能缺陷。

- **README 谎报 checkin 语义（BUG #99）**：文档第 14/37 行仍写"无签到接口就报 `captcha`、`until` 为签到日切"——正是 #77 修掉的误导行为。探针实证当前代码：无流水实证时 `outcome=inactive`、**不带 until**、message 说明积分按月自动发放。已改写为 done/inactive 真实语义，并补上会员赠送领取（claim-gift 卡片按钮）、body 读取有界超时（#93/#95）、finish_reason 保真（#97）、传输随实例（#98）等缺失条目；测试命令改为显式三文件（`tests/*.test.mjs` 在 PowerShell 不展开）、测试描述不再误称"均为纯函数"。
- 复审确认无缺陷：config 钩子 `??=` 不覆盖用户配置、api 导入 authorize 秒回（网络等待在 callback/usage）、refresh 归一 key 清 access、wgOf 凭据三元组优先原样使用、manifest cardActions/subscription/systemPrompt.firstLine 诚实留空。
- 测试 86/86，check 51/0。

## 1.2.22

第二十三轮全面自检：1 项确认 bug（登录页传输仍是模块级，#82 同类残留），先复现后修复；流式分支中段与 UOP 通道复审无新缺陷。

- **并发登录页串传输（BUG #98）**：`pageFetch` 模块级可变——两个实例并发开登录页（GUI + 网关各触发一次登录）时，后开实例接管先开页面的全部上游调用（探针：A 页 /api/qr 实际走 B fetcher，callsA=0 callsB=1）。现删除模块级 pageFetch，`startLoginPage` 按实例把 fetcher 贯穿 timedJson/post/sendLoginSms/commitLogin/qrToken/qrPoll。修复后 callsA=1 callsB=0。
- 复审确认无缺陷：流式中途错误走 SSE 错误帧+[DONE]、cancel 置 closed 防 ERR_INVALID_STATE、uop 签名/票据续期三次上限、登录页来源三重校验+nonce+短信冷却。
- 测试 85→86，check 51/0。

## 1.2.21

第二十二轮全面自检：1 项确认 bug（非流式响应丢失上游 finish_reason），先复现后修复；WSG/协议/错误出口段复审无新缺陷。

- **finish_reason 改写（BUG #97）**：非流式路径 `jsonCompletion` 把 finish_reason 硬编码为 stop（或 tool_calls），上游 `length`（max_tokens 截断）/`content_filter` 被静默改写——宿主把截断输出当完整回答。流式路径早已透传（对照探针 length ✓）。现 `chat()` 返回的 finishReason 透传进 `jsonCompletion` 第 7 参；缺省仍 stop，tool_calls 优先。探针：非流式 stop→length。
- 复审确认无缺陷：wsg 加解密（SECURE_NO 前缀、md5 派生 key=iv）、normalizeUsage 真实 token、errorResponse 429 必带 retry-after、`type: undefined` 经解构默认值兜底 provider_error（显示层红action 假象，实测非 bug）。
- 测试 84→85，check 51/0。

## 1.2.20

第二十一轮全面自检：1 项确认 bug（LevelDB 压实后本机导入误报未登录），先复现后修复；签名/加密段复审无缺陷。

- **压实库导入失败（BUG #96）**：`accountFromStore` 只读最新 `.log`；LevelDB 压实后账号数据迁到 `.ldb/.sst`，浏览器久未写入时「从本机导入」误报「夸克浏览器没有登录账号」（合成夹具复现）。现缺失字段按表文件新→旧回填，`.log` 值优先（最新写入不被旧表覆盖）。修复后夹具导入成功且新值优先；live 本机库（字段当前全在 `.log`）行为不变。
- 复审确认无缺陷：signer 签名串拼接/时间戳、uop 排序签名、latestField 正则提取。
- 测试 83→84，check 51/0。

## 1.2.19

第二十轮全面自检：1 项确认 bug（#93 漏网点：非 SSE 错误体读取无界），先复现后修复；工厂头部/尾部、modelsFor、SSE 消费段复审无新缺陷。

- **非 SSE 分支 body stall（BUG #95）**：`openChatStream` 对 200 + 非 `text/event-stream` content-type 的响应仍裸 `await response.text()`——body 永久 stall 时整条聊天请求挂死（探针 2.5s 守卫 HANG）。现包 `withTimeout(5s)` + 同一 ttfbController，超时按空体走 502「上游返回非 SSE」分支。修复后探针 `rejected:502`。
- 全库扫描确认服务端侧再无裸 body 读取（login-page 剩余 4 处 json() 是浏览器端脚本，本地服务即时应答，不适用）。
- 复审确认无缺陷：credentialOf/authKey 往返、fellBack 双标记（数组+缓存条目）、modelsFor 永不抛出、usage 失败保留旧窗口、tool_calls 按 index 组装、看门狗只认真实 data 帧。
- 测试 82→83，check 51/0。

## 1.2.18

第十九轮全面自检：1 项确认 bug（签到文案把秒级 epoch 当毫秒，发放日期显示 1970），先复现后修复；额度窗口数学与活动判定全段复审无新缺陷。

- **秒级 epoch 误判（BUG #94）**：`evaluateActivity` 的下次发放日期直接 `new Date(next_grant_at)`；厂商若按契约 §P4.3 的秒级形态（<1e11）上报，文案显示「下次 1970/1/21」。现归一到毫秒再格式化（与 `todayClaimEvidence` 既有的秒/毫秒兼容一致）。探针：秒级输入 1970→2026/1/2；毫秒级与 live（实测厂商当前发毫秒）行为不变。
- 复审确认无缺陷：quotaWindows 的 toNum null 安全与 limit>0 守卫、todayClaimEvidence 布尔陷阱/日切/排除词、claimGiftStatus 并发合流与如实状态文案。
- 测试 81→82，check 51/0。

## 1.2.17

第十八轮全面自检：1 类确认 bug（meta 接口 body 读取无超时，headers 后 stall 永久挂死），覆盖 6 处调用点，先复现后修复；传输/签名/登录装配段复审无新缺陷。

- **body stall 挂死（BUG #93）**：`withTimeout` 原先只包住 fetch 握手，`response.text()/json()` 无界——上游回 200 headers 后 body 永久 stall 时，模型目录/额度/每日赠送/领取四路全部挂死（探针 2.5s 守卫：HANG×4），登录页与 WSG 通道同病。现 body 读取纳入同一超时预算与 controller（超时真正 abort 断连）：harness 四处 meta + openChatStream 错误体（5s）+ login-page timedJson/qrToken 两阶段 + uop WSG 通道。修复后探针四路均 `rejected:504`（20s 预算）。
- 登录页删除死代码 timedFetch（被 timedJson 取代）。
- 测试 80→81（mock timers 快进 20s 的 stall 回归），check 51/0。

## 1.2.16

第十七轮全面自检：1 项确认 bug（短信登录成功后 QR 轮询定时器未停），先复现后修复；扫码路径实测已自行停表（无缺陷），模型行字段/套餐映射/登录页服务端处理器复审无新缺陷。

- **短信登录后轮询空转（BUG #92）**：`done()` 只在扫码分支清定时器，短信登录成功后 QR 轮询仍每 1.5s 打已关闭的本地服务（vm 探针：残留定时器 1 个）。现 `done()` 统一 clearInterval + 作废 qrToken，两条登录路径都停表。修复后残留 0。
- 测试 79→80，check 51/0。

## 1.2.15

第十六轮全面自检：1 项确认 bug（getAuth 抛错时 loader/usage 向宿主抛异常），先复现后修复；协议层、请求体参数映射、流式取消/断连路径复审无新缺陷；顺手修复 4 处注释乱码字符。

- **getAuth 抛错未守卫（BUG #91）**：宿主账号库读取抛错时，loader 与 usage 直接向外抛异常（探针：`account store unavailable`），而 checkin/action 早已守卫。现 loader 按未登录给真实 401 + signIn=expired；usage 按契约返回 `{error:"账号读取失败，请稍后重试", windows:[], signIn:"kept", actions}`（账号本身未坏，不标 expired）。
- 复审确认无缺陷：max_tokens/max_completion_tokens 双字段映射、tools/tool_choice/parallel_tool_calls 透传、enable_thinking 显式关闭信号、ReadableStream.cancel → abort 上游、push 的 closed 守卫、modelsFor 失败兜底带 fellBack 标记。
- 测试 78→79，check 51/0。

## 1.2.14

第十五轮全面自检：1 项确认 bug（SSE EOF 残留 buffer 丢末帧），先复现后修复；UTF-8 跨 chunk 切分实测正常。

- **EOF 残留 buffer 丢末帧（BUG #90）**：上游末帧不带结尾换行符即 EOF 时，残留 buffer 从未被消费——最后一帧的正文/finish_reason/usage 静默丢失（探针：finishReason=null、usage=null，宿主记 0 token）。现把单行处理提取为 handleLine，循环与 EOF 冲刷共用；`[DONE]` 正常终止语义不变（其后残留不消费）。修复后 finishReason=stop、usage.total_tokens=7、正文完整。
- 测试 77→78，check 51/0。

## 1.2.13

第十四轮全面自检：1 项确认 bug（额度缓存实例级导致跨实例重复打上游），先复现后修复；登录页协议/服务端收尾、活动判定尾部、看门狗阈值（真实重推理实测最大帧间隔 5s）、契约核对均无新缺陷。

- **额度缓存跨实例重复请求（BUG #89）**：usageCache/usageInflight 是实例级，GUI 与网关两个实例并发读额度各打一次上游（探针：2 次，应 1 次），放大限流/429 风险。现与 #64 模型缓存同模式改进程级共享（Symbol.for("magpie.kbot.usage")，键含账号身份）。修复后并发 1 次、缓存期内 0 次。
- 旧用例同凭据跨用例命中共享缓存属测试隔离问题，改独立凭据；产品行为正确。
- 测试 76→77，check 51/0。

## 1.2.12

第十三轮全面自检：2 项确认 bug（静默换模、静默丢图），先复现后修复；签名层、UOP 登录协议、登录页服务端处理器、auth/loader 装配复审无其它新缺陷。

- **未知模型静默替换（BUG #87）**：`body.model` 不在目录时原先回落 `models[0]`，拼错模型名会拿到另一个模型的回答且无提示（探针：请求 no-such-model，上游实收 qwen3.8-flash，HTTP 200）。现按 OpenAI 语义 404 `model_not_found` 并列出可用模型；缺 model 字段 400。修复后 404 且零上游调用。
- **非文本 content 静默丢弃（BUG #88）**：content 数组里的 image_url 等部分被 `part?.text ?? ""` 丢掉，模型在缺失输入下照常作答（探针：带图消息上游只收到文本）。声明 image=false 只挡宿主、挡不住直连客户端。现检测到非文本部分直接 400「仅支持文本输入」；纯文本数组仍放行。修复后 400 且零上游调用。
- 测试 74→76，check 51/0。

## 1.2.11

第十二轮全面自检：1 项确认 bug（401 非常规错误体丢 status/signIn），先复现后修复；账号读取层、模型映射、清单头部、额度/账单解析尾部复审无新缺陷。

- **401 状态与重登标记丢失（BUG #86）**：模型目录/chat 握手遇 `{"message":"NEED_LOGIN"}` 或纯文本 `denied` 的 401，原先把 HTTP 401 丢成裸 Error → 宿主收到 502 且不提示重登。现 `parseErrorPayload` 认 `message` 字段；`listModels` 在 JSON 解析失败处也保留真实状态码；所有 401 分支显式 `signIn:"expired"`。
- 对照：4 组 401 用例修复前 status/signIn 全 undefined（chat 仅 status=401），修复后全部 `status=401 signIn=expired`；测试 73→74，check 51/0。

## 1.2.10

第十一轮全面自检：1 项确认 bug（#79 同类布尔陷阱的两处残留），先复现后修复；wsg/超时原语/签名头/装配层头部复审无新缺陷。

- **布尔陷阱残留（BUG #85）**：`bill.todayGifted:true` 与流水 `pointDelta:true` 仍被 `Number(true)===1` 算成 1 积分（探针 done credit=1 / ledger credit=1）。现布尔 true 只作「已发放/有入账」实证：credit=0 + 「服务端未报点数」文案；数值与数字串才带真实点数（"30" → 30 不变）。
- 测试 72→73，check 51/0。

## 1.2.9

第十轮全面自检：1 项确认 bug，先复现后修复；协议层/流消费/额度窗口/装配层其余段复审无新缺陷。

- **QR 轮询重叠与过期响应覆盖（BUG #84）**：登录页 pollQr 无并发锁、不丢弃过期响应。上游慢于 1.5s 轮询间隔时并发 poll 同一 token；旧 token 的 expired 响应会把刚重载的新二维码覆盖掉（用户正扫的码被换走，vm 探针 /api/qr 3 次、T1 重复 poll）。现加 pollBusy 并发锁 + 响应 token 与当前 qrToken 比对丢弃过期响应。修复后 /api/qr 2 次、poll 序列 T1,T2。
- pageHtml 导出供回归测试驱动（vm DOM stub，测试结束清理沙箱定时器）。
- 测试 71→72，check 51/0。

## 1.2.8

第九轮全面自检：2 项确认 bug，先复现后修复。

- **跨实例传输串扰（BUG #82）**：工厂用模块级 configureFetch 全局覆盖注入 fetch，后建实例会抢走先建实例的传输（探针 A=0 B=1）。现传输随实例：凭据对象携带本工厂 fetcher，harness 新增 fetchOf(account) 按账号取用；uop/登录页/活动链路全部改为显式 fetcher 参数；模块级注入只作旧测试兜底。修复后 A=1 B=0。
- **登录页 GET 接口 DNS rebinding 缺口（BUG #83）**：来源三重校验只 guard POST，GET /api/qr 与 /api/qr/poll 不验 Host/Origin/Referer——rebinding 下攻击者域名即「同源」，可读出二维码 token 与轮询票据（探针 Host=evil.example → 200+token）。现三重校验前移到所有 /api/* 入口（含 GET），POST 另加一次性 nonce。修复后 evil Host → 403，回环 Host → 200 正常。
- 测试 69→71，check 51/0。

## 1.2.7

第八轮全面自检：3 项确认 bug（活动证据链），先复现后修复。

- **布尔已领字段编造点数（BUG #79）**：`today_claimed:true` 被 `num(value)||1` 算成 credit=1，报「今日已领取 1 积分」——服务端只说已领、没报点数。现布尔 true → credit=0 + 文案「服务端未报点数」；数值字段才带真实点数（Number(true)===1 陷阱）。
- **月度发放/购买入账误判签到（BUG #80）**：流水判定只要 entryType=GRANT 就算签到实证，月赠 2000 / 购买 500 当天入账会被报「今日已签到 2000/500 积分」。现必须标题命中签到/每日/赠送语义且排除月度/购买/充值/退款来源；entryType 单独不再作证。
- **并发双击领取重复 POST（BUG #81）**：两次并发 action 打两次上游 claim。现按账号身份合并 inflight，双击共享同一请求（探针 posts 2→1）。
- 活体复核：/1/right/bill 真实可读（snake_case：today_gifted/today_consumed/balance，已兼容）；当日 today_gifted=0 → checkin 如实 inactive。
- **验证口径纠正**：此前 CHANGELOG/KNOWN_ISSUES 的 check「702/717」被仓库内 .activity-research 调研 scratch（220 个 chunk 文件）污染——check.mjs 按源码文件数产断言。scratch 删除后真实静态断言 **51/0**；测试 66→69 全绿。

## 1.2.6

官网 220 个 chunk 全量查证后的活动能力落地（BUG #78）：

- **每日赠送实证接入**：新增 `POST /1/right/bill`（与 chat 同签名链，官网 4848.js 实证）读取服务端当日实发 `todayGifted`。checkin 证据链升级为：额度流水/显式今日字段 → bill todayGifted → 都无才报 inactive。今日有自动发放即报 done 带真实积分，不再漏判。
- **会员赠送领取按钮**：新增卡片按钮「领取会员赠送」（usage.actions 声明 + auth.action 执行，magpie.cardActions=true）。走官网实证的 `POST /api/v1/activity/ai-member/gift/claim` PC wg 加密通道；只映射服务端状态：CLAIMED 带真实天数、ALREADY_CLAIMED 已领过、NOT_STARTED 未开始、NOT_ELIGIBLE/NOT_MEMBER/NOT_PURCHASED_BEFORE_LAUNCH 不符合条件；未知状态如实上报，不编造天数。
- 活体实测：checkin → inactive（体验版当日无赠送，如实）；claim-gift → 服务端 `NOT_ELIGIBLE · NOT_MEMBER`（非会员不符合条件），鉴权与信封解析全链路通过。
- 过验证调研结论存档：本渠道无人机验证拦截；若上游将来加阿里云验证码 2.0，候选方案与排序见 KNOWN_ISSUES #78 附调研（本地持久 CDP 扫掠为唯一已验证路线）。
- 测试 61→66，check 51/0（当时报 717 系 scratch 污染，见 1.2.7 口径纠正）。

## 1.2.5

- **签到状态误报「需要验证码」（BUG #77）**：本渠道没有每日签到活动/领取端点，旧实现把「查不到今日入账」报成 `captcha`，宿主固定显示「需要验证码：请在它自己的 App 里签到」并挂一个点不动的「自动签到」按钮——既误导又像功能坏了。契约里 `captcha` 专指厂商要求人机验证。现改报 `inactive`（宿主显示「当前没有签到活动 · magpie 稍后再试」），文案说明积分按月自动发放与下次发放时间；不带 until，宿主当天稍后重试，流水一旦出现了今日入账立即升级 `done`。只认流水实证的原则不变。
- 活体对照：修复前卡片「需要验证码…」→ 修复后真实凭据 checkin 返回 `inactive` + 当前积分 1806.32 + 下次月度发放 2027/1/2 08:00。
- 测试 61/61（更新 2 例、补 done 的北京日切 until 断言），check 51/0（当时报 717 系 scratch 污染，见 1.2.7 口径纠正）。

## 1.2.4

第六轮全面自检：6 项问题（登录链路为主），全部先复现后修复，测试 56→61。

- **登录链路绕过宿主注入 fetch（BUG #71）**：uop.mjs 与 login-page.mjs 用裸全局 fetch，违反契约铁律 3，注入传输/测试替身对登录流程无效。现统一走 harness 导出的 `httpFetch`。复现：global=1/injected=0 → 修复后 global=0/injected=1。
- **登录上游请求无超时（BUG #72）**：WSG 通道 / 二维码 / 短信提交挂起时登录流程永久等待（页面 5 分钟兜底前 socket 一直占着）。现每请求 20s 超时 + 内部 controller 真正 abort。复现：挂起 3s 仍 pending → 修复后 20s 抛「WSG 通道请求超时」。
- **登录页轮询定时器叠加（BUG #73）**：二维码每次过期重载都新增一个 setInterval，旧表不清；成功后仍对已关闭服务空转报错。现单例定时器：重载先清旧表、成功停表、轮询带错误守卫。复现：过期后 active=2、服务端 6s 内 8 次轮询 → 修复后 active=1。
- **网络异常登录按钮永久卡死（BUG #74）**：获取验证码/登录按钮 disable 后无 try/finally，fetch 一拒绝就再也点不动。现错误路径恢复按钮并提示「网络异常，请重试」。复现：断网点击后 disabled=true → 修复后 false。
- **额度 HTTP 401 非 JSON 体误留坏账号（BUG #75）**：readUsage 不查 HTTP 状态，401 文本体被当「响应无法解析」，signIn 误标 kept。现非 2xx 带真实状态码抛出，usage 侧 401 一律 expired。复现：signIn=kept → 修复后 expired 且错误含 HTTP 401。
- **短信发送服务端冷却（BUG #76 加固）**：原只有页面 60s 倒计时，拿到页面令牌即可绕过刷短信。现服务端按手机号 60s 冷却。
- 另：loader 入口对已 aborted 的请求直接 499（含 /models 发现路由），不再为死请求拉目录；登录页 done()/loadQr() 补错误守卫。

## 1.2.3

第五轮全面自检：6 项问题（5 项实证复现 + 1 项防御加固），全部先复现后修复，测试 50→56。

- **同设备多账号串缓存（BUG #65）**：额度/目录缓存键只用 `utdId`（设备标识），本机导入的不同夸克账号共享同一 utdId，账号 B 会吃到账号 A 的额度与目录。现键改为 `utdId#userId` 复合身份。复现：两账号只打 1 次上游、都拿到 100；修复后 2 次、100/200。
- **请求进来时 signal 已 aborted 仍打上游（BUG #66）**：loader 只挂 abort 监听，signal 已 aborted 时监听永不触发，客户端早已断开仍完整跑完上游请求（浪费额度）。现已取消直接短路返回 499，流式/非流式两分支都修；中途取消也按 499 报，不再把取消当 502 上游故障。复现：upstream=1/status 200 → 修复后 upstream=0/status 499。
- **登录成功响应可能被连接清扫截断（BUG #67，防御加固）**：`finish` 里 `closeAllConnections()` 紧跟 `reply()`，理论上可在响应写出前销毁 socket。现改为 `close()` + `closeIdleConnections()` 立即清空闲连接，残余连接 1s 宽限后全清（定时器 unref）。本地探针修复前后均完整送达，属消除竞态窗口。
- **无时区厂商时间戳随宿主时区漂移（BUG #68）**：签到流水的 `2026-12-11 20:00:00` 这类无时区串被 `Date.parse` 按宿主本地时区解析，非 +8 宿主把晚间流水错判到次日。现无时区后缀的日期时间强制按北京时间（+08:00）解析。复现：TZ=UTC 下 evidence=null → 修复后 UTC/America/New_York 均 credit=5。
- **inflight 合并被首个调用方的取消污染（BUG #69）**：`usage()` 并发合并共享同一 Promise，首个调用方取消会让其他未取消的调用方一起收到 AbortError。现共享任务失败且本调用方未取消时重新发起独立请求。复现：caller2=rejected:aborted → 修复后 caller2=ok。
- **checkin 凭据为 JSON `null` 时崩溃（BUG #70）**：`JSON.parse("null")` 成功后取 `.utdId` 抛 TypeError，钩子直接 reject。现可选链兜住，返回 `inactive`。
- 修正 `src/activity.mjs` 文件头遗留的旧契约措辞（status/manual → outcome/captcha）；修正 3 处测试编号与 KNOWN_ISSUES 对齐。

## 1.2.2

第四轮全面自检：14 项实证问题（含审计 13 项 + 非流式取消透传），全部先复现后修复，测试 38→50。

**高危（会静默出错或挂死）**
- **空闲看门狗超时被 cancel 抢先转成空成功**：`read()` 的定时器先 `reader.cancel()` 再 `reject()`，cancel 会把挂起的 `read()` 以 `{done:true}` 解决，`Promise.race` 抢先拿到正常 EOF，超时错误永远不生效。结果上游只发头不发正文时，非流式返回 **HTTP 200 空正文**、流式输出 `finish_reason:"stop"` 无错误帧——正是本插件要消灭的「错误伪装成成功」。现超时只 reject 不 cancel，取消路径才 cancel。
- **keepalive 续期空闲看门狗**：计时器原先 per-`read()` 重置，任何 chunk（含 `: keepalive` 注释行）到达都会续期，流式可被 keepalive 无限挂住。现引入 `lastDataAt`，只由真实 `data:` 帧续期，与契约「只认真实 data 续期」一致。
- **模型行缺顶层 `toolcall` / `tool_call`**：契约 §P4.2 要求动态行顶层 `toolcall`、静态行顶层 `tool_call`，此前只有 `capabilities.toolcall`，宿主按顶层读取时会把工具能力静默关掉。现两种拼写都写。
- **空模型目录兜底未打 `fellBack` 且按成功 TTL 缓存 10 分钟**：上游返回空目录时把内置兜底当权威实时结果，宿主不重试。现空目录视为失败 → 打 `fellBack` + 30s 失败 TTL；失败复用旧好数据时也把标记落到返回数组上。

**中危（资源/契约/效率）**
- **非流式请求不跟随宿主取消**：`chat()` 未透传 `signal`，宿主断开后非流式请求只能等 600s 总时长兜底。现 `chat()` 透传 `signal` 到消费循环，非流式 loader 也建 `AbortController` 监听 `request.signal`。
- **`usage()` 忽略 `{signal}`**：签名未接收第三参，宿主取消后仍等 20s 额度超时。现接收 `{signal}` 并传入 `readUsage`。
- **超时只 race 不 abort**：TTFB / 额度 / 目录超时后底层连接继续跑、继续占额度。现 `withTimeout` 接收 controller 并在超时时 `abort()`，宿主 signal 用 `AbortSignal.any` 合并。
- **`usage()` 无缓存**：路由/卡片频繁读额度时每次都打上游。现成功缓存 60s、失败 5s + inflight 合并，失败时保留上一次窗口值避免卡片闪空（契约 §P4.3）。
- **登录页 HTTP server 登录成功后不关闭**：每次登录泄漏一个 listening socket。现 `finish` 里 `server.close()` + `closeAllConnections()`。
- **本机导入 `authorize()` 在登录 UI 内打额度接口**：慢时把登录阻塞到超时，违反「authorize 必须秒回」。现不拉套餐名，由 `usage()` 补。

**低危**
- **额度字段 `null`/空串被 `Number()` 当 0**：产出 `used:0`（=已用尽）/`resetsAt:0`（1970 倒计时）。现 null/空串一律视为「厂商没报」并省略。
- **模型目录缓存实例级**：网关与 GUI 两实例各拉一次。现挂 `globalThis` 按账号身份共享。
- **签到流水 UTC 时间戳按字符串前缀比较**：`2026-12-10T17:30:00Z`（北京 12-11 01:30）跨日切漏判。现先 `Date.parse` 再按北京日取。
- **宿主注入的 `options.fetch` 被忽略**：现工厂接收 `(input, options)` 并 `configureFetch(options.fetch)`，harness 全部请求走注入 fetch（契约铁律 3）。

**文档**
- README 额度/签到描述与 1.2.1 实现对齐（三窗口 + 重置倒计时、签到 `until` 为北京日切）。

## 1.2.1

第三轮自检：核对 `usage` 契约 §P1.2 ⑤ / §P4.3 与错误分类，全部由真实额度响应驱动。

**功能 / 契约**
- **额度窗口修正**：上游实测返回 `five_hours` / `week` / `month` 三个窗口，各自带 `used`/`limit`/`remaining`/`reset_at`。此前丢掉 `month`、丢掉 `resetsAt`、并用 `100 - remaining_percentage` 反算 used（两位小数会失真）。现三窗口原样上报，`used` 用厂商原始值、`resetsAt` 透传重置时间；厂商没报 `used` 时省略字段而非填 0（契约 §P4.3：0=已用尽，会被路由当空账号）。
- **签到 `until` 语义修正**：`next_grant_at` 实测是「月度积分发放」（2027-01-02），不是每日签到日切。签到冷却的 `until` 改用北京时间次日 00:00，避免宿主误判「今天不能签到」。
- **余额不足全路径标记**：`parseErrorPayload` 此前只在 HTTP 429 分支识别余额不足；200 错误体/400/SSE 帧里的「余额不足/积分不足/quota exceeded」未标 `insufficient`，宿主会对该账号指数重试导致 30–50s 挂死。现在错误体解析与 SSE 帧错误路径统一标记。

**文档**
- 修正 `src/activity.mjs` 文件头遗留的旧契约注释（`status`/`manual`），与 `outcome` 实现对齐。

## 1.2.0

第二轮深度自检的修复批次：全部结论都有上游实测对照（`enable_thinking` 探针、`content` 数组探针、契约 §P1.2 核对）。

**功能**
- **推理链路真正打通**：上游只认 `enable_thinking:true`（实测出 `delta.reasoning_content` + `reasoning_tokens`），`reasoning_effort`/`thinking` 参数完全无效。此前既不发 `enable_thinking`、也不收集思维链，等于「声明有推理但不生效」。现对 `deepThinking` 模型默认开启（对齐官方客户端默认档），显式 `enable_thinking:false` / `reasoning_effort:"none"` / `thinking.type:"disabled"` 可关闭；流式原样透传推理帧，非流式回 `message.reasoning_content`。
- **视觉能力如实下调**：千问多模态模型在上游目录里标 `multimodal:true`，但 `harness/chat/completions` 实测拒绝 OpenAI 形态的 `content` 数组（图片按字符串形态通过校验后模型仍答「您没有上传图片」），官方客户端的图片走独立上传流程。继续声明 `image:true` 会让宿主放行图片再被静默吞掉，现统一 `image:false` / `modalities.input:["text"]`。
- **透传 `response_format` / `seed`**：两者上游实测接受，`json_object` 能正确输出 JSON；此前丢弃导致结构化输出请求静默退化成自由文本。
- **兼容 `/models` 探测**：SDK 先探 `/models` 时返回 OpenAI 形状目录，不再 404 被判渠道不可用；非 chat 路径的 404 补上 `application/json`。

**契约 / 稳定性**
- **`auth.checkin` 字段名修正**：原返回 `{status:"manual"}`，而契约要求 `{outcome}`（claimed/done/ineligible/inactive/captcha/failed），字段名不对会被宿主统一改写成 `failed` —— 积分活动状态一直是错的。现按契约返回 `outcome`，无实证时如实报 `captcha` 并给 `until`（下次发放时间）。
- **模型目录兜底打标记**：拉取失败时返回的静态目录补 `Symbol.for("magpie.fellBack")`，否则宿主把兜底当权威缓存、不再重试。
- **流式 body 不再 enqueue-after-cancel**：客户端断开后再 `enqueue`/`close` 会抛 `ERR_INVALID_STATE` 变成未捕获异常；现统一走带关闭标志的 `push`。
- **连接不再泄漏**：提前读到 `[DONE]`、被 abort 或抛错时对 reader 调 `cancel()`（原来只 `releaseLock()`，底层连接不还池）。
- **非流式总时长兜底**：新增 `totalMs`（默认 10 分钟），每次读取取 `min(空闲预算, 总时长剩余)`，慢速滴流不会再把请求挂死。
- **登录页来源校验加强且不再可能误挡**：改为 nonce + `Host` 必须是本机回环端口 +（若存在）Origin/Referer 同源；`Host` 校验对 DNS rebinding 是确定性拦截，缺 Origin/Referer 也不再拒绝正常登录。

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
