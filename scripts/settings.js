import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { createRuntime } from '../lib/bridge.js'
import { handshake } from '../lib/handshake.js'
import { listHelpers } from '../lib/helperCatalog.js'
import { createHelperEnvHandlers, HELPER_ENV_PATH } from '../lib/helperEnvRoutes.js'
import { createSettingsHandlers, SETTINGS_PATH } from '../lib/settingsRoutes.js'

const { store, helperEnv } = createRuntime()
const settings = createSettingsHandlers({ store })
const helpers = createHelperEnvHandlers({
  env: helperEnv, getHelpers: () => listHelpers(store.get().helper.enableMaintenanceHelpers),
  probeBlenderFacts: async signal => helperEnv.noteBlenderSession(await handshake({ ...store.get(), signal })),
})
const token = randomUUID()
const scripts = ['vendor/preact.umd.js', 'vendor/hooks.umd.js', 'vendor/compat.umd.js', 'scripts/settingsPanel.js']
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Blender Bridge</title><style>
body{--dsw-alias-bg-base:#f5f6f8;--dsw-alias-bg-layer-1:white;--dsw-alias-bg-layer-2:#eff2f5;
--dsw-alias-border-l1:#dce1e6;--dsw-alias-border-l2:#bec6d0;--dsw-alias-brand-primary:#126c73;
--dsw-alias-label-primary:#1c2633;--dsw-alias-label-secondary:#586778;--dsw-alias-state-error-primary:#ac332d;
--dsw-alias-state-success-primary:#16754d;--dsw-alias-state-warn-primary:#99550a;
font:15px/1.5 system-ui;color:#1c2633;max-width:1080px;margin:auto;padding:24px;background:#f5f6f8}
</style><main id="panel"></main>${scripts.map(src => '<script src="/'+src+'"></script>').join('')}`
const server = createServer(async (req, res) => {
  const origin = 'http://127.0.0.1:' + server.address().port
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
      method: req.method, headers: req.headers, body: post ? Buffer.concat(chunks) : undefined,
    }))
    res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text())
  } catch (error) { console.error(error.message); reject(500) }
})
server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + '/' + token))
