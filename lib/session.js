import { open, unlink } from 'node:fs/promises'
import path from 'node:path'
import { HANDSHAKE_CODE } from './handshake.js'
import { sendExecute } from './protocol.js'

// Recheck inside Blender itself, including the gap between snapshot and edit.
const identity = `import os as _bridgeOs, bpy as _bridgeBpy
_bridgeScene = _bridgeBpy.context.scene
_bridgeTarget = [_bridgeOs.getpid(), _bridgeBpy.data.as_pointer(), _bridgeBpy.data.filepath, _bridgeScene.session_uid, _bridgeScene.name]
`

/** @param {(options: import('./protocol.js').SendOptions) => Promise<{response: unknown}>} [send] */
export function createSession(send = sendExecute) {
  let target
  let generation = 0
  let queue = Promise.resolve()
  function reset() {
    target = undefined
    generation++
  }
  function transport(config, name) {
    const status = name === 'blender_mcp_status'
    const expected = target
    const revision = generation
    return async (code, overrides = {}) => {
      const hello = code === HANDSHAKE_CODE
      if (!status && (!expected || generation !== revision)) throw Error('Run blender_mcp_status again before continuing.')
      const check = status ? '' : 'if _bridgeTarget != ' + JSON.stringify(expected) +
        ': raise RuntimeError("Blender target changed. Run blender_mcp_status and inspect again.")\n'
      try {
        const reply = await send({
          ...config, ...overrides, connectRetries: 3,
          code: identity + check + code + (hello ? '\nresult["bridgeTarget"] = _bridgeTarget' : ''),
        })
        const response = /** @type {{status?: string, result?: {bridgeTarget?: unknown}, message?: string}} */ (reply.response)
        if (status && hello && revision === generation && response?.status === 'ok') {
          const next = response.result?.bridgeTarget
          if (!Array.isArray(next) || next.length !== 5) throw Error('Invalid Blender identity')
          if (JSON.stringify(next) !== JSON.stringify(target)) generation++
          target = next
        }
        if (response?.message?.includes('Blender target changed')) reset()
        return reply
      } catch (error) {
        if (name === 'blender_mcp_exec' && !['connect-refused','connect-timeout'].includes(error.code)) {
          reset()
          error.message += ' Execution outcome uncertain. Check status and inspect before continuing. Do not retry automatically.'
        }
        throw error
      }
    }
  }
  function serialize(dir, port, task, signal) {
    const job = queue.then(async () => {
      signal?.throwIfAborted()
      const file = path.join(dir, 'write-' + port + '.lock')
      const lock = await open(file, 'wx').catch(error => {
        if (error.code === 'EEXIST') throw Error('Blender busy. Check running sessions before clearing ' + file)
        throw error
      })
      try {
        await lock.writeFile(String(process.pid))
        signal?.throwIfAborted()
        return await task()
      } finally {
        await lock.close()
        await unlink(file)
      }
    })
    queue = job.catch(() => {})
    return job
  }
  return { transport, serialize, reset }
}
