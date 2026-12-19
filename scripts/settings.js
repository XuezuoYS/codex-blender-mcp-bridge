import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { createRuntime } from '../lib/runtime.js'
import { scripts, pageHeader } from '../lib/settingsPage.js'
import { createPanelHandlers } from '../lib/panelHandlers.js'
import { SETTINGS_PATH } from '../lib/settingsRoutes.js'
import { HELPER_ENV_PATH } from '../lib/helperEnvRoutes.js'

const { settings, helpers } = createPanelHandlers(createRuntime(), { http: true })
const token = randomUUID()
const html = pageHeader + scripts.map(src => '<script src="/'+src+'"></script>').join('')
function getPort() {
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('Settings server is not listening')
  return address.port
}
const server = createServer(async (req, res) => {
  const origin = 'http://127.0.0.1:' + getPort()
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'")
  res.setHeader('Referrer-Policy','no-referrer')
  function reject(code) { res.writeHead(code).end() }
  if ('http://' + req.headers.host !== origin || (req.method === 'POST' && req.headers.origin !== origin)) return reject(403)
  try {
    if (req.url === '/' + token && req.method === 'GET') {
      res.setHeader('Set-Cookie', 'bridge=' + token + '; HttpOnly; SameSite=Strict; Path=/api/blender-bridge/')
      res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' }).end(html)
      return
    }
    if (scripts.includes(req.url.slice(1)) && req.method === 'GET') {
      const data = await readFile(new URL('../' + req.url.slice(1), import.meta.url))
      res.writeHead(200, { 'Content-Type': 'text/javascript;charset=utf-8' }).end(data)
      return
    }
    if (!req.headers.cookie?.split('; ').includes('bridge=' + token)) return reject(403)
    const url = new URL(req.url, origin)
    const actions = url.pathname === SETTINGS_PATH ? [settings.get, settings.post]
      : url.pathname === HELPER_ENV_PATH ? [helpers.status, helpers.install] : null
    if (!actions || !['GET','POST'].includes(req.method)) return reject(404)
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      if ((size += chunk.length) > 65536) return reject(413)
      chunks.push(chunk)
    }
    const post = req.method === 'POST'
    const response = await actions[Number(post)](new Request(url, {
      method: req.method, headers: { 'content-type': req.headers['content-type'] ?? '' }, body: post ? Buffer.concat(chunks) : undefined,
    }))
    if (!(response instanceof Response)) return reject(500)
    res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text())
  } catch (error) { console.error(error.message); reject(500) }
})
server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + getPort() + '/' + token))
