/**
 * 官方首行钉头：清单里 `systemPrompt.firstLine` 为空串（未核实）时整条逻辑不激活，
 * 绝不凭空造一句「官方 system prompt」。
 */
export function pinFirstLine(text, firstLine) {
  const value = String(text ?? "")
  if (value.startsWith(firstLine)) return value
  const breakAt = value.indexOf("\n")
  const rest = breakAt < 0 ? "" : value.slice(breakAt).replace(/^(?:[ \t]*\n)+/, "")
  return rest === "" ? firstLine : `${firstLine}\n\n${rest}`
}

export function withOfficialFirstLine(messages, firstLine) {
  if (!firstLine || !Array.isArray(messages)) return messages
  let changed = false
  const next = messages.map((message) => {
    if (message?.role !== "system" && message?.role !== "developer") return message
    if (typeof message.content !== "string") return message
    const pinned = pinFirstLine(message.content, firstLine)
    if (pinned === message.content) return message
    changed = true
    return { ...message, content: pinned }
  })
  if (!changed && !messages.some((message) => message?.role === "system" || message?.role === "developer")) {
    return [{ role: "system", content: firstLine }, ...messages]
  }
  return changed ? next : messages
}
