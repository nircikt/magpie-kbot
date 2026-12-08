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

function accountFromStore(storeDir) {
  for (const entry of readdirSync(storeDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(storeDir, entry.name)
    let files
    try { files = readdirSync(dir) } catch { continue }
    const logFile = files.filter((name) => /\.log$/.test(name)).sort().pop()
    if (!logFile) continue
    let text
    try { text = readFileSync(join(dir, logFile), "utf8") } catch { continue }
    const values = Object.fromEntries(ACCOUNT_KEYS.map((key) => [key, latestField(text, key)]))
    if (values.nickname && values.uId && values.utdId) return values
  }
  return null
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
