import mammoth from 'mammoth'

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

export async function extractDocxScriptText(file) {
  if (!file) throw new Error('请先选择 DOCX 文件')
  const isDocx = /\.docx$/i.test(file.name || '') || file.type === DOCX_MIME
  if (!isDocx) throw new Error('仅支持 .docx 文档，旧版 .doc 请先另存为 .docx')

  let result
  try {
    result = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() })
  } catch {
    throw new Error('无法读取 DOCX：文件可能损坏、被加密或不是有效 Word 文档')
  }

  const text = String(result?.value || '').replace(/\r\n/g, '\n').trim()
  if (!text) {
    throw new Error('DOCX 中没有可导入的文本（可能是扫描件、纯图片或空文档），请转换后再导入')
  }

  const mammothWarnings = Array.isArray(result?.messages) ? result.messages : []
  const warnings = [
    'DOCX 会按文档阅读顺序提取普通正文段落；复杂表格、文本框内容请在解析预览中核对场序。',
    ...mammothWarnings
      .map((m) => String(m?.message || '').trim())
      .filter(Boolean)
      .slice(0, 5),
  ]
  return { text, warnings }
}
