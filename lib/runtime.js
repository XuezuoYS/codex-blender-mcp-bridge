import path from 'node:path'
import manifest from '../plugin.json' with { type: 'json' }
import { defaultSettings } from './config.js'
import { createHelperEnv, defaultCodexHome } from './helperEnv.js'
import { createSettingsStore } from './settingsStore.js'

export const pluginRoot = path.resolve(import.meta.dirname, '..')
export const warn = message => console.error(message)

export function createRuntime(codexHome = defaultCodexHome()) {
  const store = createSettingsStore({ codexHome, defaults: defaultSettings(), warn })
  const helperEnv = createHelperEnv({
    codexHome, pluginRoot, packageVersion: manifest.version, warn, getConfig: () => store.get().helper,
  })
  return { store, helperEnv }
}
