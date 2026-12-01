import { defineConfig } from 'vite'
import { officialResponse } from './src/host/ascend-docs.js'

function officialDocs(server) {
  server.middlewares.use('/official', async (req, res) => {
    const response = await officialResponse(new Request(new URL(req.url, 'http://127.0.0.1'), { method: req.method }))
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(await response.text())
  })
}

export default defineConfig({
  plugins: [{ name: 'ascend-docs', configureServer: officialDocs, configurePreviewServer: officialDocs }],
})
