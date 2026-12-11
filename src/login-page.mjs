import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { newUtdId, uopAccessRequest } from "./uop.mjs"
import { httpFetch, withTimeout } from "./harness.mjs"

const QR_LIB = readFileSync(new URL("./vendor/qrcode.js", import.meta.url), "utf8")
const BASE_URI = "https://uop.quark.cn/cas/"
const CLIENT_ID = "533"
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36"
const UTDID = newUtdId()
// BUG #98（#82 同类残留）：pageFetch 原是模块级——两个实例并发开登录页时，后开的
// 会接管先开页面的上游传输。现传输由 startLoginPage 按实例贯穿所有助手，不再共享可变全局。
const UPSTREAM_MS = 20_000
// BUG #110：本地登录页 POST 体上限与到达超时。合法载荷只有手机号/验证码/票据（几百字节），
// 原先无上限累积：8MB 体也照单全收（本机任意进程可打爆内存），慢速滴流还能把 handler 永久挂住。
const BODY_MAX_BYTES = 16 * 1024
const BODY_MS = 10_000

// BUG #93：握手 + body 读取共用一个超时预算与 controller——headers 200 后 body stall
// 原先会让 response.json() 永久挂起，登录页卡死且连接不释放。
function timedJson(url, init = {}, fetchImpl) {
  const controller = new AbortController()
  const task = (fetchImpl || httpFetch)(url, { ...init, signal: controller.signal }).then((response) => response.json())
  return withTimeout(task, UPSTREAM_MS, `登录上游请求超时（${UPSTREAM_MS}ms）`, 504, controller)
}

function post(path, body, fetchImpl) {
  return timedJson(`${BASE_URI}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": USER_AGENT,
      referer: `${BASE_URI}custom/login?custom_login_type=mobile&client_id=${CLIENT_ID}&display=pc`,
    },
    body: new URLSearchParams(body).toString(),
  }, fetchImpl)
}

function sendLoginSms(phone, fetchImpl) {
  return uopAccessRequest({ method: "cas.sendSmsCodeForLogin", utdid: UTDID, params: { mobile: phone }, fetcher: fetchImpl })
}

function commitLogin({ phone, smsCode }, fetchImpl) {
  return post("custom/login/commit?custom_login_type=mobile", {
    display: "pc",
    client_id: CLIENT_ID,
    change_uid: "0",
    base_uri: BASE_URI,
    origin: "",
    transmission_mode: "",
    nc_scene: "nvc_login",
    nc_appkey: "CF_APP_uc_usercenter",
    nvc_appkey: "FFFF0N0000000000ABDE",
    scene_v2: "1ml1ondj",
    login_name: phone,
    sms_code: smsCode,
  }, fetchImpl)
}

async function qrToken(fetchImpl) {
  // 需要读响应头（set-cookie），故两阶段：握手与 json 读取共用同一 controller 与预算（BUG #93）。
  const controller = new AbortController()
  const response = await withTimeout(
    (fetchImpl || httpFetch)(`https://uop.quark.cn/cas/ajax/getTokenForQrcodeLogin?client_id=${CLIENT_ID}`, { headers: { "user-agent": USER_AGENT }, signal: controller.signal }),
    UPSTREAM_MS, `登录上游请求超时（${UPSTREAM_MS}ms）`, 504, controller,
  )
  const json = await withTimeout(response.json(), UPSTREAM_MS, `登录上游响应读取超时（${UPSTREAM_MS}ms）`, 504, controller)
  const token = json?.data?.members?.token
  if (!token) throw new Error(json?.message || "获取二维码失败")
  const jar = (response.headers.getSetCookie?.() ?? []).map((item) => item.split(";")[0]).join("; ")
  const query = new URLSearchParams({
    uc_param_str: "",
    token,
    tid: randomUUID().replace(/-/g, "").slice(0, 16),
    client_id: CLIENT_ID,
    uc_biz_str: "S:custom|OPT:SAREA@0|OPT:IMMERSIVE@1|OPT:BACK_BTN_STYLE@0",
    platform: "win",
  })
  return { token, qr: `https://su.quark.cn/8_iWD15?${query}`, jar }
}

function qrPoll(token, jar, fetchImpl) {
  return timedJson(`https://uop.quark.cn/cas/ajax/getServiceTicketByQrcodeToken?token=${encodeURIComponent(token)}&client_id=${CLIENT_ID}`, {
    headers: { "user-agent": USER_AGENT, cookie: jar },
  }, fetchImpl)
}

export function pageHtml(nonce) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>登录 Kbot</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; display: flex; align-items: center; justify-content: center; min-height: 100vh; background: radial-gradient(circle at 20% 10%, #e8f0ff, #f5f7fb 60%); font-family: "Microsoft YaHei", Arial, sans-serif; color: #1f2329; }
  .card { width: 420px; padding: 30px 32px 26px; background: #fff; border-radius: 18px; box-shadow: 0 18px 48px rgba(31, 35, 41, .12); }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .sub { font-size: 13px; color: #8a9099; margin: 0 0 20px; }
  .tabs { display: flex; gap: 22px; border-bottom: 1px solid #eef1f5; margin-bottom: 22px; }
  .tabs button { padding: 0 0 12px; border: 0; background: none; font-size: 15px; color: #646a73; cursor: pointer; border-bottom: 2px solid transparent; }
  .tabs button.on { color: #3370ff; border-color: #3370ff; font-weight: 600; }
  .pane { display: none; }
  .pane.on { display: block; }
  .field { display: flex; gap: 10px; margin-bottom: 14px; align-items: center; }
  .field.hidden { display: none; }
  input { flex: 1; height: 46px; padding: 0 14px; border: 1px solid #d5dae3; border-radius: 10px; font-size: 15px; outline: none; }
  input:focus { border-color: #3370ff; }
  button.primary { height: 46px; padding: 0 20px; border: 0; border-radius: 10px; background: #3370ff; color: #fff; font-size: 15px; cursor: pointer; white-space: nowrap; }
  button.primary:disabled { background: #a9c1ff; cursor: default; }
  button.ghost { height: 46px; padding: 0 16px; border: 1px solid #d5dae3; border-radius: 10px; background: #fff; font-size: 14px; cursor: pointer; white-space: nowrap; }
  button.ghost:disabled { color: #a5abb5; cursor: default; }
  .field img { height: 46px; width: 120px; border: 1px solid #d5dae3; border-radius: 10px; cursor: pointer; }
  .submit { width: 100%; height: 48px; border: 0; border-radius: 10px; background: #3370ff; color: #fff; font-size: 16px; cursor: pointer; margin-top: 6px; }
  .submit:disabled { background: #a9c1ff; }
  .hidden { display: none !important; }
  .msg { min-height: 20px; font-size: 13px; color: #f54a45; margin: 10px 0 0; }
  .msg.ok { color: #34c724; }
  #qr { width: 240px; height: 240px; margin: 4px auto 12px; }
  #qr svg { width: 240px; height: 240px; }
  .qr-tip { text-align: center; font-size: 13px; color: #646a73; }
  .done { display: none; text-align: center; padding: 40px 0; }
  .done h2 { font-size: 20px; margin: 0 0 8px; color: #34c724; }
  .done p { font-size: 13px; color: #646a73; }
</style>
</head>
<body>
<div class="card">
  <div id="form-area">
    <h1>登录</h1>
    <p class="sub">扫码登录，或用手机号登录</p>
    <div class="tabs">
      <button data-tab="qr" class="on">扫码登录</button>
      <button data-tab="sms">手机号登录</button>
    </div>
    <div class="pane on" id="pane-qr">
      <div id="qr"></div>
      <p class="qr-tip" id="qr-tip">正在获取二维码…</p>
    </div>
    <div class="pane" id="pane-sms">
      <div class="field">
        <input id="phone" maxlength="11" inputmode="numeric" placeholder="请输入手机号">
        <button class="ghost" id="send">获取验证码</button>
      </div>
      <div class="field" id="sms-row">
        <input id="sms" maxlength="6" inputmode="numeric" placeholder="请输入短信验证码">
      </div>
      <button class="submit" id="login">登录</button>
      <p class="msg" id="msg"></p>
    </div>
  </div>
  <div class="done" id="done"><h2>登录成功</h2><p>可以关闭此页面，回到 magpie 继续。</p></div>
</div>
<script>${QR_LIB}</script>
<script>
const PAGE_NONCE = ${JSON.stringify(nonce)};
const post = (path, data) => fetch(path, { method: "POST", headers: { "content-type": "application/json", "x-page-nonce": PAGE_NONCE }, body: JSON.stringify(data) });
const msg = document.getElementById("msg");
const qrTip = document.getElementById("qr-tip");
const sendBtn = document.getElementById("send");
let qrToken = "";
let countdown = 0;

function showMsg(text, ok) { msg.textContent = text || ""; msg.className = ok ? "msg ok" : "msg"; }
function done(ticket) {
  // BUG #92：登录成功（扫码或短信）必须停掉 QR 轮询并作废 token——本地服务随 finish 关闭，
  // 残留定时器会每 1.5s 对已关闭服务空转报错（短信路径原先漏停）。
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  qrToken = "";
  document.getElementById("form-area").style.display = "none";
  document.getElementById("done").style.display = "block";
  post("/api/ticket", { ticket }).catch(() => {});
}

document.querySelectorAll(".tabs button").forEach((button) => button.addEventListener("click", () => {
  document.querySelectorAll(".tabs button").forEach((item) => item.classList.toggle("on", item === button));
  document.querySelectorAll(".pane").forEach((pane) => pane.classList.toggle("on", pane.id === "pane-" + button.dataset.tab));
}));

function renderQr(content) {
  const code = qrcode(0, "M");
  code.addData(content);
  code.make();
  document.getElementById("qr").innerHTML = code.createSvgTag({ cellSize: 6, margin: 2 });
}

async function loadQr() {
  try {
    const response = await fetch("/api/qr");
    const data = await response.json();
    if (!data.qr) { qrTip.textContent = data.error || "获取二维码失败"; return; }
    qrToken = data.token;
    renderQr(data.qr);
    qrTip.textContent = "打开夸克 App 扫码登录";
    pollQr();
  } catch { qrTip.textContent = "网络异常，刷新页面重试"; }
}

let pollTimer = null;
let pollBusy = false;
function pollQr() {
  // 单例定时器（BUG #73）：过期重载不再叠加轮询；成功后停表，避免对已关闭服务空转报错。
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    // BUG #84：并发锁 + 过期响应丢弃。上游慢于轮询间隔时不再并发 poll；
    // 旧 token 的 expired 响应不能把刚重载的新二维码覆盖掉（用户正扫的码被换走）。
    if (!qrToken || pollBusy) return;
    const token = qrToken;
    pollBusy = true;
    try {
      const response = await fetch("/api/qr/poll?token=" + encodeURIComponent(token));
      const data = await response.json();
      if (token !== qrToken) return;
      if (data.ticket) { clearInterval(pollTimer); pollTimer = null; qrTip.textContent = "扫码成功"; done(data.ticket); }
      else if (data.expired) { qrToken = ""; loadQr(); }
    } catch {}
    finally { pollBusy = false; }
  }, 1500);
}

function startCountdown(seconds) {
  countdown = seconds;
  sendBtn.disabled = true;
  sendBtn.textContent = countdown + "s";
  const timer = setInterval(() => {
    countdown -= 1;
    if (countdown <= 0) {
      clearInterval(timer);
      sendBtn.disabled = false;
      sendBtn.textContent = "重新获取";
      return;
    }
    sendBtn.textContent = countdown + "s";
  }, 1000);
}

sendBtn.addEventListener("click", async () => {
  if (countdown > 0) return;
  const phone = document.getElementById("phone").value.trim();
  if (!/^1\\d{10}$/.test(phone)) { showMsg("请输入正确的手机号"); return; }
  sendBtn.disabled = true;
  // 网络异常必须恢复按钮（BUG #74）：原先 fetch 一拒绝按钮就永久卡死，用户无法再登录。
  try {
    const response = await post("/api/sms/send", { phone });
    const data = await response.json();
    if (!data.ok) {
      showMsg(data.message || "获取验证码失败");
      return;
    }
    showMsg(data.message || "验证码已发送", true);
    document.getElementById("sms").focus();
    startCountdown(60);
  } catch { showMsg("网络异常，请重试"); }
  finally { if (countdown <= 0) sendBtn.disabled = false; }
});

document.getElementById("login").addEventListener("click", async () => {
  const phone = document.getElementById("phone").value.trim();
  const smsCode = document.getElementById("sms").value.trim();
  if (!/^1\\d{10}$/.test(phone)) { showMsg("请输入正确的手机号"); return; }
  if (!smsCode) { showMsg("请输入短信验证码"); return; }
  const loginBtn = document.getElementById("login");
  loginBtn.disabled = true;
  try {
    const response = await post("/api/sms/login", { phone, smsCode });
    const data = await response.json();
    if (data.ticket) { done(data.ticket); return; }
    showMsg(data.message || "登录失败");
  } catch { showMsg("网络异常，请重试"); }
  finally { loginBtn.disabled = false; }
});

loadQr();
</script>
</body>
</html>`
}

export function startLoginPage({ timeoutMs = 5 * 60_000, open = true, onReady, fetcher } = {}) {
  // BUG #98：传输随实例——本页面所有上游调用只用发起实例注入的 fetcher，并发页面互不接管。
  const instanceFetch = typeof fetcher === "function" ? fetcher : null
  return new Promise((resolve, reject) => {
    let settled = false
    let server = null
    let timer = null
    const jars = new Map()
    // 服务端短信冷却（BUG #76 加固）：客户端倒计时可被绕过，本地页面令牌拿到后也不能刷短信。
    const smsCooldown = new Map()
    // 一次性页面令牌：防止本机其它页面 POST /api/ticket 抢注登录态（技能 P2 安全项）。
    const nonce = randomUUID()
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      // 登录结束（成功/超时/报错）必须关掉本地服务，否则每次登录泄漏一个 listening socket（BUG #58）。
      // 先 close + 只清空闲连接：正在写出的成功响应不能被截断；残余连接 1s 宽限后全清（BUG #67 加固）。
      try { server?.close() } catch {}
      try { server?.closeIdleConnections?.() } catch {}
      const sweep = setTimeout(() => { try { server?.closeAllConnections?.() } catch {} }, 1000)
      sweep.unref?.()
      if (error) reject(error)
      else resolve(value)
    }
    const reply = (response, payload, status = 200) => {
      response.writeHead(status, { "content-type": "application/json; charset=utf-8" })
      response.end(JSON.stringify(payload))
    }
    // BUG #110：拒收超大/超时的请求体——先停读并回真实状态码，再限时销毁连接，
    // 不能继续累积，也不能让对端慢速滴流把 handler 永久挂住。
    const rejectBody = (response, request, status, message) => {
      try { request.pause() } catch {}
      try {
        response.writeHead(status, { "content-type": "application/json; charset=utf-8", connection: "close" })
        response.end(JSON.stringify({ message }))
      } catch {}
      const kill = setTimeout(() => { try { request.destroy() } catch {} }, 500)
      kill.unref?.()
    }
    server = createServer((request, response) => {
      const url = new URL(request.url, "http://127.0.0.1")
      // BUG #83：来源三重校验对所有 /api/* 生效（含 GET）。只 guard POST 时，DNS rebinding
      // 下攻击者域名即「同源」，GET /api/qr 与 /api/qr/poll 会把二维码 token 与轮询票据读走。
      const port = server?.address()?.port
      const allowedHosts = port ? new Set([`127.0.0.1:${port}`, `localhost:${port}`]) : new Set()
      const allowedOrigins = port ? [`http://127.0.0.1:${port}`, `http://localhost:${port}`] : []
      const host = String(request.headers.host || "").toLowerCase()
      const origin = String(request.headers.origin || "")
      const referer = String(request.headers.referer || "")
      const hostOk = allowedHosts.has(host)
      const originOk = origin === "" || allowedOrigins.includes(origin)
      const refererOk = referer === "" || allowedOrigins.some((base) => referer === `${base}/` || referer.startsWith(`${base}/`))
      const sourceOk = hostOk && originOk && refererOk
      if (url.pathname.startsWith("/api/") && !sourceOk) {
        reply(response, { message: "来源未授权" }, 403)
        return
      }
      if (url.pathname === "/") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        response.end(pageHtml(nonce))
        return
      }
      if (url.pathname === "/api/qr") {
        qrToken(instanceFetch)
          .then((data) => { jars.set(data.token, data.jar); reply(response, { token: data.token, qr: data.qr }) })
          .catch((error) => reply(response, { error: String(error.message) }))
        return
      }
      if (url.pathname === "/api/qr/poll") {
        const token = url.searchParams.get("token") || ""
        qrPoll(token, jars.get(token) || "", instanceFetch)
          .then((json) => {
            const status = Number(json?.status)
            const ticket = json?.data?.members?.service_ticket || ""
            reply(response, { ticket, expired: status === 50004002 })
            if (ticket) finish(null, { serviceTicket: ticket })
          })
          .catch((error) => reply(response, { error: String(error.message) }))
        return
      }
      if (request.method === "POST") {
        // 来源三重校验已在 /api/* 入口执行（BUG #83）；POST 再加一次性 nonce：
        // 页面脚本内的常量，跨源页面读不到本页 HTML，拿不到 nonce 就 POST 不进来。
        if (request.headers["x-page-nonce"] !== nonce) {
          reply(response, { message: "来源未授权" }, 403)
          return
        }
        // BUG #117：多字节 UTF-8 字符可能跨 TCP 分块到达，逐块把 Buffer 拼进字符串
        // 会把半个字符解成 U+FFFD（实测票据 sta中文测试ABC → sta\uFFFD\uFFFD\uFFFD文测试ABC，却仍报 ok:true）。
        // 收齐 Buffer 再一次性解码：等价 setEncoding 的 StringDecoder，但保留精确字节计数供 413 守卫用。
        const chunks = []
        let bodyBytes = 0
        let bodyDone = false
        const bodyTimer = setTimeout(() => {
          if (bodyDone) return
          bodyDone = true
          rejectBody(response, request, 408, "请求体读取超时")
        }, BODY_MS)
        request.on("data", (chunk) => {
          if (bodyDone) return
          bodyBytes += chunk.length
          if (bodyBytes > BODY_MAX_BYTES) {
            bodyDone = true
            clearTimeout(bodyTimer)
            rejectBody(response, request, 413, "请求体过大")
            return
          }
          chunks.push(chunk)
        })
        request.on("error", () => { bodyDone = true; clearTimeout(bodyTimer) })
        request.on("end", async () => {
          if (bodyDone) return
          bodyDone = true
          clearTimeout(bodyTimer)
          const body = Buffer.concat(chunks).toString("utf8")
          let payload = {}
          try { payload = JSON.parse(body || "{}") } catch {}
          // BUG #117 同类（#116/#70）：JSON null/字符串/数字/数组都能解析成功，
          // 随后 payload.ticket / payload.phone 会崩，把裸 TypeError 当 200 回给客户端。
          if (!payload || typeof payload !== "object" || Array.isArray(payload)) payload = {}
          try {
            if (url.pathname === "/api/sms/send") {
              const phone = String(payload.phone || "")
              const last = smsCooldown.get(phone)
              if (last && Date.now() - last < 60_000) {
                reply(response, { ok: false, message: "发送过于频繁，请 60 秒后再试" })
                return
              }
              const json = await sendLoginSms(phone, instanceFetch)
              const status = String(json?.status ?? "")
              const message = String(json?.message ?? "")
              const ok = status === "20000" || status === "2000000"
              if (ok) smsCooldown.set(phone, Date.now())
              const note = /register/i.test(message) ? "该手机号未注册，已按注册流程发送验证码（可能稍慢）" : "验证码已发送"
              reply(response, { ok, message: ok ? note : message || "获取验证码失败" })
              return
            }
            if (url.pathname === "/api/sms/login") {
              const json = await commitLogin({ phone: payload.phone, smsCode: payload.smsCode }, instanceFetch)
              const ticket = typeof json?.data === "string" ? json.data : ""
              reply(response, { ticket, message: ticket ? "" : json?.message || "登录失败" })
              if (ticket) finish(null, { serviceTicket: ticket })
              return
            }
            if (url.pathname === "/api/ticket") {
              const ticket = String(payload.ticket || "")
              reply(response, { ok: Boolean(ticket) })
              if (ticket) finish(null, { serviceTicket: ticket })
              return
            }
          } catch (error) {
            reply(response, { message: String(error.message) })
            return
          }
          reply(response, { message: "未知接口" }, 404)
        })
        return
      }
      response.writeHead(404)
      response.end()
    })
    server.listen(0, "127.0.0.1", () => {
      const pageUrl = `http://127.0.0.1:${server.address().port}/`
      onReady?.(pageUrl)
      if (open && process.platform === "win32") {
        spawn("cmd", ["/c", "start", "", pageUrl], { detached: true, stdio: "ignore" }).unref()
      }
      timer = setTimeout(() => finish(new Error("等待登录超时")), timeoutMs)
    })
    server.on("error", (error) => finish(error))
  })
}
