/**
 * G20（PR #2 评审）：宿主校验工具输出必须是「无损 JSON」——对象里带 undefined 的字段会被拒
 * （INVALID_TOOL_OUTPUT: value is not lossless JSON）。master_models 在三个宿主版本上都栽在这，
 * 而当时的单测用 toEqual 全绿（toEqual 放过 undefined 属性）。所以这里用 toStrictEqual。
 */
import { describe, it, expect } from 'vitest'
import { toolOutput } from '../src/tool-output.ts'

describe('工具输出 · 无损 JSON', () => {
  it('undefined 字段被去掉（模型没有 description 时就是这样挂的）', () => {
    expect(toolOutput({ models: [{ provider: 'wb-proxy', model: 'space-bunny', name: undefined }] }))
      .toStrictEqual({ models: [{ provider: 'wb-proxy', model: 'space-bunny' }] })
  })
  it('数组里的 undefined 变 null（JSON 语义），不丢位置', () => {
    expect(toolOutput({ xs: [undefined, 1] })).toStrictEqual({ xs: [null, 1] })
  })
  it('非对象包成 { result }；null / 空值照旧', () => {
    expect(toolOutput(3)).toStrictEqual({ result: 3 })
    expect(toolOutput(null)).toStrictEqual({ result: null })
    expect(toolOutput([1])).toStrictEqual({ result: [1] })
  })
  it('本来就干净的对象原样（含嵌套日期字符串）', () => {
    const v = { at: new Date(0).toISOString(), list: [{ a: 1 }], n: 0 }
    expect(toolOutput(v)).toStrictEqual(v)
  })
})
