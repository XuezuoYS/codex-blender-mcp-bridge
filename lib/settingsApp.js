import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import manifest from '../plugin.json' with { type: 'json' }
import { createPanelHandlers, pageHeader, scripts } from './settingsPage.js'
import { SETTINGS_PATH } from './settingsRoutes.js'
import { HELPER_ENV_PATH } from './helperEnvRoutes.js'

const uri = `ui://blender-bridge/settings-${manifest.version}.html`
export const resource = { uri, name: 'Blender Bridge 设置', mimeType: 'text/html;profile=mcp-app' }
const open = 'blender_mcp_settings'
const action = 'blender_mcp_settings_action'
const routes = ['read', 'save', 'environment', 'refresh', 'install']
export const settingsTools = [
  {
    name: open, title: resource.name,
    description: 'Open the interactive Blender Bridge settings panel. No Blender connection needed.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: uri }, 'openai/outputTemplate': uri },
  },
  {
    name: action, description: 'Private settings panel requests. Only for use by the interactive component.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['token', 'operation'],
      properties: { token: { type: 'string' }, operation: { type: 'string', enum: routes },
        body: { type: 'string', maxLength: 65536 } } },
    _meta: { ui: { visibility: ['app'] } },
  },
]

export async function readPanel() {
  const files = ['scripts/settingsApp.js', ...scripts]
  const sources = await Promise.all(files.map(file => readFile(new URL('../' + file, import.meta.url), 'utf8')))
  const text = pageHeader + sources.map(source =>
    '<script>' + source.replace(/<\/script/gi, '<\\/script') + '\n</script>').join('')
  return { uri, mimeType: resource.mimeType, text, _meta: { ui: { prefersBorder: true } } }
}

export function createSettingsApp(runtime) {
  const { settings, helpers } = createPanelHandlers(runtime)
  // Keep the session credential out of model-visible content and cached HTML.
  const token = randomUUID()
  return async function call(name, args, signal) {
    if (name === open) return {
      content: [{ type: 'text', text: 'Blender Bridge 设置。若未显示交互面板，请在插件目录运行 npm run settings，打开终端显示的本机链接。' }],
      _meta: { panelToken: token },
    }
    const { operation, body } = args
    if (name !== action || args.token !== token || !routes.includes(operation)) throw Error('请重新打开 Blender Bridge 设置。')
    const write = operation === 'save' || operation === 'install'
    if (write && (typeof body !== 'string' || body.length > 65536)) throw Error('Invalid settings payload')
    const config = operation === 'read' || operation === 'save'
    const path = config ? SETTINGS_PATH : HELPER_ENV_PATH
    const request = new Request('http://localhost' + path + (operation === 'refresh' ? '?refresh=1' : ''), {
      signal, method: write ? 'POST' : 'GET', headers: { 'content-type': 'application/json' },
      body: write ? body : undefined,
    })
    const handler = config ? (write ? settings.post : settings.get) : (write ? helpers.install : helpers.status)
    const response = await handler(request)
    return { content: [], _meta: { status: response.status, body: await response.text() } }
  }
}
