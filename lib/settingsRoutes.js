import { asResponse, json, postJson } from './panelHttp.js'
import { SettingsStoreError } from './settingsStore.js'

/** Route path used by the settings page. */
export const SETTINGS_PATH = '/api/blender-bridge/settings'
/** Largest accepted JSON request body. */
const MAX_BODY_CHARS = 64 * 1024
/** Largest accepted operation list. */
const MAX_OPS = 100

/**
 * @param {unknown} error - failure
 * @returns {{ kind: string, message: string }} JSON-safe error
 */
function describe(error) {
  if (error instanceof SettingsStoreError) return { kind: error.kind, message: error.message }
  return { kind: 'settings-error', message: error instanceof Error ? error.message : String(error) }
}

function snapshot(store) {
  return {
    status: 'ready',
    value: store.get(),
    base: store.getDefaults(),
    revision: store.getRevision(),
    writable: true,
    updatedAt: store.getUpdatedAt(),
  }
}

export function createSettingsHandlers(options) {
  const actions = createSettingsActions(options)
  return { get: () => asResponse(actions.get()), post: request => postJson(request, actions.post) }
}

export function createSettingsActions({ store }) {
  return {
    async get() {
      try {
        return json(200, snapshot(store))
      } catch (error) {
        return json(500, { ok: false, error: describe(error) })
      }
    },
    async post(text) {
      if (text.length > MAX_BODY_CHARS) {
        return json(413, { ok: false, error: { kind: 'body', message: 'Request body is too large.' } })
      }
      /** @type {unknown} */
      let body
      try {
        body = JSON.parse(text)
      } catch {
        return json(400, { ok: false, error: { kind: 'body', message: 'Request body must be JSON.' } })
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return json(400, { ok: false, error: { kind: 'body', message: 'Request body must be an object.' } })
      }
      const record = /** @type {Record<string, unknown>} */ (body)
      const ops = record.ops
      const expectedRevision = record.expectedRevision
      if (!Array.isArray(ops) || ops.length === 0 || ops.length > MAX_OPS) {
        return json(400, { ok: false, error: { kind: 'invalid', message: `ops must be an array of 1..${MAX_OPS} changes.` } })
      }
      if (typeof expectedRevision !== 'string' || expectedRevision === '') {
        return json(400, { ok: false, error: { kind: 'invalid', message: 'expectedRevision is required.' } })
      }
      try {
        const result = store.update(
          /** @type {{ op: string, path: string[], value: any }[]} */ (ops),
          expectedRevision,
        )
        if (result.ok !== true) {
          return json(409, { ...snapshot(store), ok: false, conflict: true })
        }
        return json(200, { ...snapshot(store), ok: true })
      } catch (error) {
        const failure = describe(error)
        const status = failure.kind === 'write-failed' ? 500 : 400
        return json(status, { ok: false, error: failure })
      }
    },
  }
}
