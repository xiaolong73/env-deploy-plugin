export function replaceOfficialParameters(source, replacements = []) {
  const lines = source.split('\n')
  let offset = 0
  const positions = lines.map((text) => {
    const line = { text, offset }
    offset += text.length + 1
    return line
  })
  const edits = replacements.map((replacement) => {
    const { from, to, line } = replacement ?? {}
    if (typeof from !== 'string' || !from.trim() || typeof to !== 'string' || !to.trim()
      || /[\x00\r\n]/.test(from) || /[\x00\r\n]/.test(to)) {
      throw new Error('参数替换需提供原文和新值，两者均为非空的单行文本。')
    }
    if (line !== undefined && (!Number.isInteger(line) || line < 1 || line > lines.length)) {
      throw new Error('替换行号必须指向官方代码块中的实际行。')
    }
    const scope = line === undefined ? source : positions[line - 1].text
    const found = scope.indexOf(from)
    if (found < 0) throw new Error(`指定原文不存在${line === undefined ? '' : `（第 ${line} 行）`}，请核对官方代码块。`)
    if (scope.indexOf(from, found + 1) >= 0) throw new Error('指定原文在范围内出现多次，请给出行号或更精确的原文。')
    const start = found + (line === undefined ? 0 : positions[line - 1].offset)
    const sourceLine = line ?? source.slice(0, start).split('\n').length
    return { start, end: start + from.length, line: sourceLine, from, to }
  }).sort((left, right) => left.start - right.start)

  const parts = []
  offset = 0
  for (const { start, end, to } of edits) {
    if (start < offset) throw new Error('参数替换的位置重叠，请把同一段原文合并为一次替换。')
    parts.push(source.slice(offset, start), to)
    offset = end
  }
  return { body: [...parts, source.slice(offset)].join(''), changes: edits.map(({ line, from, to }) => ({ line, from, to })) }
}
