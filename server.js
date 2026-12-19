import { createInterface } from 'node:readline'
import manifest from './plugin.json' with { type: 'json' }
import { createBridge } from './lib/bridge.js'

const bridge = createBridge()
const pending = new Map()
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')

async function respond({ id, method, params = {} }) {
  if (id === undefined) {
    if (method === 'notifications/cancelled') pending.get(params?.requestId)?.abort()
    return
  }
  switch (method) {
    case 'initialize':
      return send({ id, result: {
        protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} }, serverInfo: { name: manifest.name, version: manifest.version },
        instructions: 'Begin each editing turn with blender_mcp_status and inspect the target. Never retry a lost write.',
      } })
    case 'ping': return send({ id, result: {} })
    case 'tools/list': return send({ id, result: { tools: bridge.tools } })
    case 'tools/call': {
      const controller = new AbortController()
      pending.set(id, controller)
      try {
        const result = await bridge.call(params.name, params.arguments ?? {}, controller.signal)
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
  for (const controller of pending.values()) controller.abort()
  await bridge.close()
})
