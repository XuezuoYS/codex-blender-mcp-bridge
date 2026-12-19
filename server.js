import { createInterface } from 'node:readline'
import manifest from './plugin.json' with { type: 'json' }
import { createSettingsApp, settingsTools, resource, readPanel } from './lib/settingsApp.js'
import { blenderTools } from './lib/toolCatalog.js'

// Share initialization across simultaneous first requests. Listing tools needs no runtime.
let runtime, bridge
const getRuntime = () => runtime ??= import('./lib/runtime.js').then(module => module.createRuntime())
const panelCall = createSettingsApp(getRuntime)
async function callBlender(name, args, signal) {
  bridge ??= Promise.all([import('./lib/bridge.js'), getRuntime()])
    .then(([module, shared]) => module.createBridge(shared))
  const instance = await bridge
  signal.throwIfAborted()
  return instance.call(name, args, signal)
}

let closed = false
const pending = new Map()
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const send = message => !closed && process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')

/** @param {{id?: string|number, method: string, params?: Record<string, any>}} request */
async function respond({ id, method, params = {} }) {
  if (id === undefined) {
    if (method === 'notifications/cancelled') pending.get(params?.requestId)?.abort()
    return
  }
  switch (method) {
    case 'initialize':
      return send({ id, result: {
        protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {}, resources: {} }, serverInfo: { name: manifest.name, version: manifest.version },
        instructions: 'Begin each editing turn with blender_mcp_status and inspect the target. Never retry a lost write.',
      } })
    case 'ping': return send({ id, result: {} })
    case 'resources/list': return send({ id, result: { resources: [resource] } })
    case 'resources/templates/list': return send({ id, result: { resourceTemplates: [] } })
    case 'resources/read':
      if (params.uri !== resource.uri) return send({ id, error: { code: -32002, message: 'Unknown resource' } })
      try { return send({ id, result: { contents: [await readPanel()] } }) }
      catch (error) { return send({ id, error: { code: -32603, message: error.message } }) }
    case 'tools/list': return send({ id, result: { tools: [...blenderTools, ...settingsTools] } })
    case 'tools/call': {
      const controller = new AbortController()
      pending.set(id, controller)
      try {
        const call = settingsTools.some(tool => tool.name === params.name) ? panelCall : callBlender
        const result = await call(params.name, params.arguments ?? {}, controller.signal)
        send({ id, result })
      } catch (error) {
        send({ id, result: { isError: true, content: [{ type: 'text', text: error.message }] } })
      } finally {
        pending.delete(id)
      }
      return
    }
    default: send({ id, error: { code: -32601, message: 'Method not found' } })
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on('line', line => {
  let request
  try { request = JSON.parse(line) } catch {
    return send({ id: null, error: { code: -32700, message: 'Parse error' } })
  }
  if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return send({ id: null, error: { code: -32600, message: 'Invalid request' } })
  }
  void respond(request)
})
input.on('close', async () => {
  closed = true
  for (const controller of pending.values()) controller.abort()
  if (runtime) await (await runtime).helperEnv.dispose()
})
