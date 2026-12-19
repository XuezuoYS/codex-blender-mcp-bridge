import { randomUUID } from 'node:crypto'
import { attachImage } from './imageAttachment.js'
import path from 'node:path'
import { createRenderStats } from './renderStats.js'
import { createSendGate } from './sendGate.js'
import { createSnapshotTracker } from './snapshotPolicy.js'
import { createSession } from './session.js'
import { makeTools } from './tools.js'
import { createRuntime, pluginRoot, warn } from './runtime.js'
import { blenderTools } from './toolCatalog.js'

export function createBridge(runtime = createRuntime()) {
  const { store, helperEnv } = runtime
  const session = createSession()
  const sessionId = process.env.CODEX_THREAD_ID || randomUUID()
  const gate = createSendGate({ limitOf: () => store.get().maxConcurrentSends })
  const renderStats = createRenderStats()
  const snapshotState = createSnapshotTracker({
    get enabled() { return store.get().snapshot.enabled },
    get on() { return store.get().snapshot.on },
    get everyWrites() { return store.get().snapshot.everyWrites },
    get onDestructive() { return store.get().snapshot.onDestructive },
  })
  let turn = 0, pushes = 0, timedOut = false, filePath = '', endpoint = ''
  async function call(name, args, signal) {
    const config = store.get()
    const address = JSON.stringify([config.host, config.port])
    if (address !== endpoint) {
      session.reset()
      endpoint = address
      filePath = ''
    }
    const options = {
      ...config, helperEnv, renderStats, snapshotState, warn,
      helpersDir: path.join(pluginRoot, 'helpers'),
      helperTimeoutMs: config.helper.timeoutMs, helperMaxOutputChars: config.helper.maxOutputChars,
      enableMaintenanceHelpers: config.helper.enableMaintenanceHelpers,
      send: session.transport(config, name),
      withSendSlot: (task, signal) => gate.run(task, signal),
      withWriteLock: task => session.serialize(store.paths.dir, config.port, task, signal),
      resolveSession: () => ({ sessionId, turn, workspaceDir: process.env.CODEX_BLENDER_WORKSPACE || store.paths.dir }),
      imageSupport: async () => true,
      attachImage: (file, mimeType) => attachImage(file, mimeType, helperEnv, signal),
      knownFilePath: () => filePath, noteFilePath: (_, value) => { filePath = value },
      timeoutWarning: () => timedOut, noteTimeout: () => { timedOut = true },
      clearTimeoutNote: () => { timedOut = false },
      undoPushCount: () => pushes, noteUndoPush: () => { pushes++ },
    }
    const tool = makeTools(options).find(item => item.name === name)
    if (!tool) throw Error('Unknown tool: ' + name)
    const value = await tool.execute(args, { signal })
    if (name === 'blender_mcp_status' && value.connected) {
      turn++
      snapshotState.startTurn(sessionId)
    }
    if (value.connected === false || value.incident || (config.guard.enabled && value.guard?.verified === false)) session.reset()
    const { image, ...structuredContent } = value
    const content = tool.output.render(args, value).map(block => block.type === 'image' ? block.attachment : block)
    if (image?.mimeType === 'image/jpeg' && value.bytes > 12 * 1024 * 1024) {
      content.push({ type: 'text', text: 'Attached a reduced JPEG preview. Use the original file for full-resolution checks.' })
    }
    const isError = ['error','blocked','refused','failed'].includes(value.status) ||
      (name === 'blender_mcp_exec' && value.status === 'timeout') || value.connected === false
    return { content, structuredContent, isError }
  }
  return { tools: blenderTools, call, close: () => helperEnv.dispose() }
}
