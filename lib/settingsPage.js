import { handshake } from './handshake.js'
import { listHelpers } from './helperCatalog.js'
import { createHelperEnvHandlers } from './helperEnvRoutes.js'
import { createSettingsHandlers } from './settingsRoutes.js'

export function createPanelHandlers({ store, helperEnv }) {
  const settings = createSettingsHandlers({ store })
  const helpers = createHelperEnvHandlers({
    env: helperEnv, getHelpers: () => listHelpers(store.get().helper.enableMaintenanceHelpers),
    probeBlenderFacts: async signal => helperEnv.noteBlenderSession(await handshake({ ...store.get(), signal })),
  })
  return { settings, helpers }
}

export const scripts = ['vendor/preact.umd.js', 'vendor/hooks.umd.js', 'vendor/compat.umd.js', 'scripts/settingsPanel.js']
export const pageHeader = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Blender Bridge</title><style>
body{--dsw-alias-bg-base:#f5f6f8;--dsw-alias-bg-layer-1:white;--dsw-alias-bg-layer-2:#eff2f5;
--dsw-alias-border-l1:#dce1e6;--dsw-alias-border-l2:#bec6d0;--dsw-alias-brand-primary:#126c73;
--dsw-alias-label-primary:#1c2633;--dsw-alias-label-secondary:#586778;--dsw-alias-state-error-primary:#ac332d;
--dsw-alias-state-success-primary:#16754d;--dsw-alias-state-warn-primary:#99550a;
font:15px/1.5 system-ui;color:#1c2633;max-width:1080px;margin:auto;padding:24px;background:#f5f6f8}
</style><main id="panel"></main>`
