import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

const EXTENSION_STORE_ROOT = "Default/Local Extension Settings"
const ACCOUNT_KEYS = ["nickname", "uId", "utdId", "kps_wg", "sign_wg", "vcode", "service_ticket", "uid_wsg"]

export function localQuarkUserData(env = process.env) {
  const local = env.LOCALAPPDATA || join(homedir(), "AppData", "Local")
  return join(local, "Quark", "User Data")
}

function latestField(text, name) {
  const re = new RegExp('"' + name + '":"([^"]*)"', "g")
  let match
  let last = null
  while ((match = re.exec(text))) if (match[1]) last = match[1]
  return last
}

function fieldsFrom(text) {
  return Object.fromEntries(ACCOUNT_KEYS.map((key) => [key, latestField(text, key)]))
}

function accountFromStore(storeDir) {
  // BUG #111：完整凭据优先。原先遇到第一个 nickname+uId+utdId 就 return，
  // 排序靠前的残缺目录会遮蔽后面真正完整的账号，让「从本机导入」误报缺少字段。
  let partial = null
  for (const entry of readdirSync(storeDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(storeDir, entry.name)
    let files
    try { files = readdirSync(dir) } catch { continue }
    const logFile = files.filter((name) => /\.log$/.test(name)).sort().pop()
    let values = {}
    if (logFile) {
      try { values = fieldsFrom(readFileSync(join(dir, logFile), "utf8")) } catch {}
    }
    // BUG #96：LevelDB 压实后账号数据从 .log 迁到 .ldb/.sst；只读 .log 会在浏览器
    // 久未写入时误报「没有登录账号」。缺失字段按表文件新→旧回填，.log 值优先（最新写入）。
    const need = ["nickname", "uId", "utdId", "kps_wg", "sign_wg", "vcode"]
    if (need.some((key) => !values[key])) {
      const tables = files.filter((name) => /\.(ldb|sst)$/.test(name)).sort().reverse()
      for (const name of tables) {
        let text
        try { text = readFileSync(join(dir, name), "utf8") } catch { continue }
        const found = fieldsFrom(text)
        for (const key of ACCOUNT_KEYS) if (!values[key] && found[key]) values[key] = found[key]
        if (need.every((key) => values[key])) break
      }
    }
    if (values.nickname && values.uId && values.utdId) {
      if (values.kps_wg && values.sign_wg && values.vcode) return values
      if (!partial) partial = values
    }
  }
  // 没有完整凭据时才退回残缺候选，让 readAccount 如实报「缺少字段」而不是谎报没有账号。
  return partial
}

export function readAccount(userDataDir = localQuarkUserData()) {
  if (!existsSync(userDataDir)) throw new Error("本机没有找到夸克浏览器数据目录")
  const storeDir = join(userDataDir, EXTENSION_STORE_ROOT)
  if (!existsSync(storeDir)) throw new Error("夸克浏览器数据目录缺少账号存储")
  const values = accountFromStore(storeDir)
  if (!values) throw new Error("夸克浏览器没有登录账号，请先登录")
  const missing = ["kps_wg", "sign_wg", "vcode"].filter((key) => !values[key])
  if (missing.length) throw new Error(`账号凭据缺少字段：${missing.join("、")}，请在夸克浏览器重新登录`)
  return {
    nickname: values.nickname,
    userId: values.uId,
    utdId: values.utdId,
    kpsWg: values.kps_wg,
    signWg: values.sign_wg,
    vcode: values.vcode,
    serviceTicket: values.service_ticket || "",
    uidWsg: values.uid_wsg || "",
    userDataDir,
  }
}
