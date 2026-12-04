/**
 * G7 ⑥：插件给所有工具声明的输出格式是「对象」（toolDef 的 output.schema），宿主会校验。
 * 工具返回数组 / 字符串 / 空值时宿主报 `"value" must be an object`（3090 上 master_sessions 每次都这样）。
 * 这里兜底：对象原样返回，别的包成 { result }。
 */
export function toolOutput(v: unknown): Record<string, unknown> {
  const o = v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : { result: v ?? null }
  // G20：宿主还要求输出是「无损 JSON」：对象里带 undefined 的字段会被拒（INVALID_TOOL_OUTPUT: value is not lossless JSON，
  // PR #2 的 master_models 在三个宿主版本上都栽在这）⇒ 过一遍 JSON，undefined 字段去掉、数组里的 undefined 变 null
  return JSON.parse(JSON.stringify(o)) as Record<string, unknown>
}
