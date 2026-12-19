import { listHelpers } from './helperCatalog.js'
import { createHelperActions, createHelperEnvHandlers } from './helperEnvRoutes.js'
import { createSettingsActions, createSettingsHandlers } from './settingsRoutes.js'

export function createPanelHandlers({ store, helperEnv }, { http = false } = {}) {
  const settings = (http ? createSettingsHandlers : createSettingsActions)({ store })
  const helpers = (http ? createHelperEnvHandlers : createHelperActions)({
    env: helperEnv, getHelpers: () => listHelpers(store.get().helper.enableMaintenanceHelpers),
    probeBlenderFacts: async signal => {
      const { handshake } = await import('./handshake.js')
      helperEnv.noteBlenderSession(await handshake({ ...store.get(), signal }))
    },
  })
  return { settings, helpers }
}
