import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function readServerApiToken() {
  try {
    const txt = fs.readFileSync(path.join(__dirname, 'server', '.env'), 'utf8')
    const m = txt.match(/^\s*API_TOKEN\s*=\s*(\S+)\s*$/m)
    return m ? m[1] : ''
  } catch {
    return ''
  }
}
const API_TOKEN = readServerApiToken()

// 后端未起/重启中时，Vite 内置代理错误处理只回 500 空 body，前端拿不到原因，
// 只能显示「请求失败 (500)」（提取页会误报成提取失败）。改成可读的 503 JSON：
// 代理不可达 ≠ 业务报错，UI 才能提示「后端未响应，请稍后重试」。
// 本监听先于 Vite 内置监听注册，内置监听见 headersSent 会跳过，不会覆盖。
function reportProxyError(proxy) {
  proxy.on('error', (err, req, res) => {
    if (!res || res.headersSent || res.writableEnded || typeof res.writeHead !== 'function') return
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({
      error: `后端服务未响应（${err.code || err.message}），可能正在重启，请稍后重试`,
    }))
  })
}

export default defineConfig({
  plugins: [vue()],
  server: {
    host: '127.0.0.1',
    proxy: {
      '/api': {
        target: process.env.VITE_API_TARGET || 'http://127.0.0.1:3000',
        changeOrigin: true,
        configure: (proxy) => {
          if (API_TOKEN) {
            proxy.on('proxyReq', (proxyReq) => {
              proxyReq.setHeader('x-api-token', API_TOKEN)
            })
          }
          reportProxyError(proxy)
        },
      },
      '/uploads': {
        target: process.env.VITE_API_TARGET || 'http://127.0.0.1:3000',
        changeOrigin: true,
        configure: reportProxyError,
      },
      '/rh-api': {
        target: 'https://www.runninghub.cn',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/rh-api/, ''),
      },
    },
  },
})
