import { createCipheriv, createDecipheriv, createHash } from "node:crypto"
import { KBOT_SECRET, SECURE_NO_HEX } from "./signer.mjs"

const SECURE_NO = Number.parseInt(SECURE_NO_HEX, 16)

function keyIv(secret = KBOT_SECRET) {
  return Buffer.from(createHash("md5").update(secret).digest("hex").slice(0, 16), "ascii")
}

export function wsgEncrypt(plaintext) {
  const init = keyIv()
  const cipher = createCipheriv("aes-128-cbc", init, init)
  const prefix = Buffer.alloc(2)
  prefix.writeUInt16BE(SECURE_NO, 0)
  const body = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()])
  return Buffer.concat([prefix, body]).toString("base64")
}

export function wsgDecrypt(value) {
  const input = Buffer.from(String(value), "base64")
  if (input.length <= 2) throw new Error("wsg 密文长度不合法")
  const init = keyIv()
  const decipher = createDecipheriv("aes-128-cbc", init, init)
  return Buffer.concat([decipher.update(input.subarray(2)), decipher.final()]).toString("utf8")
}
