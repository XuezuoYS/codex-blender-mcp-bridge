import { randomUUID } from 'node:crypto'
import { attachImage } from './imageAttachment.js'
import path from 'node:path'
import manifest from '../plugin.json' with { type: 'json' }
import { defaultSettings } from './config.js'
import { createHelperEnv, defaultCodexHome } from './helperEnv.js'
import { createRenderStats } from './renderStats.js'
import { createSendGate } from './sendGate.js'
import { createSettingsStore } from './settingsStore.js'
import { createSnapshotTracker } from './snapshotPolicy.js'
import { createSession } from './session.js'
import { makeTools } from './tools.js'

export const pluginRoot = path.resolve(import.meta.dirname, '..')
const warn = message => console.error(message)

export function createRuntime(codexHome = defaultCodexHome()) {
  const store = createSettingsStore({ codexHome, defaults: defaultSettings(), warn })
  const helperEnv = createHelperEnv({
    codexHome, pluginRoot, packageVersion: manifest.version, warn, getConfig: () => store.get().helper,
  })
  return { store, helperEnv }
}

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
  const tools = makeTools({}).map(({ name, description, inputSchema }) => ({
    name, description, inputSchema,
    annotations: { readOnlyHint: ['blender_mcp_status','blender_mcp_inspect','blender_mcp_helpers','blender_mcp_render_status'].includes(name) },
  }))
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
      withWriteLock: task => session.serialize(store.paths.dir, config.port, task),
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
  return { tools, call, close: () => helperEnv.dispose() }
}
