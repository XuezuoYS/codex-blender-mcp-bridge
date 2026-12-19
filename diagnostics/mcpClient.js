import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import path from 'node:path'

export function startClient(env = process.env, server = path.resolve(import.meta.dirname, '../server.js')) {
  const child = spawn(process.execPath, [server], {
    env, stdio: ['pipe','pipe','inherit'], windowsHide: true,
  })
  let seq = 0
  const pending = new Map()
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    const { id, result, error } = JSON.parse(line)
    const job = pending.get(id)
    pending.delete(id)
    if (error) job.reject(Error(error.message))
    else job.resolve(result)
  })
  child.on('exit', () => {
    for (const job of pending.values()) job.reject(Error('Server exited'))
  })
  function request(method, params = {}) {
    const id = ++seq
    const job = Promise.withResolvers()
    pending.set(id, job)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n')
    return job.promise
  }
  return {
    request,
    async initialize() {
      const result = await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'probe', version: '1' } })
      child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
      return result
    },
    call: (name, args = {}) => request('tools/call', { name: 'blender_mcp_' + name, arguments: args }),
    close: () => child.stdin.end(),
  }
}
