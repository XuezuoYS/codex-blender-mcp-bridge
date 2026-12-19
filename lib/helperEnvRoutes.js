import { asResponse, json, postJson } from './panelHttp.js'
import { computeReadiness, HelperEnvError } from './helperEnv.js'

/** Route path used by the browser half. */
export const HELPER_ENV_PATH = '/api/blender-bridge/helper-env'
/** Largest accepted JSON request body. */
const MAX_BODY_CHARS = 2048

/**
 * @param {unknown} error - failure
 * @returns {{ kind: string, message: string }} JSON-safe error
 */
function describe(error) {
  if (error instanceof HelperEnvError) return { kind: error.kind, message: error.message }
  return { kind: 'env-error', message: error instanceof Error ? error.message : String(error) }
}

export function createHelperEnvHandlers(options) {
  const actions = createHelperActions(options)
  return {
    status: request => asResponse(actions.status(new URL(request.url).searchParams.get('refresh') === '1')),
    install: request => postJson(request, actions.install),
  }
}

export function createHelperActions({ env, getHelpers, probeBlenderFacts }) {
  const status = async (refresh = false) => {
    try {
      const value = await env.status({ refresh })
      const readiness = computeReadiness(value, getHelpers())
      return json(200, {
        ...value,
        helpers: { total: readiness.total, ready: readiness.ready, baseOnly: readiness.baseOnly },
      })
    } catch (error) {
      return json(500, { ok: false, error: describe(error) })
    }
  }

  const install = async (text, signal) => {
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
    const action =
      typeof body === 'object' && body !== null ? /** @type {Record<string, unknown>} */ (body).action : undefined
    if (action !== 'install' && action !== 'rebuild') {
      return json(400, {
        ok: false,
        error: { kind: 'invalid-action', message: 'action must be "install" or "rebuild".' },
      })
    }
    if (probeBlenderFacts !== undefined) {
      try {
        await probeBlenderFacts(signal)
      } catch {
        // A missing live session is fine when a saved base exists.
      }
    }
    try {
      await env.startInstall(action)
      return json(202, { ok: true, state: 'running' })
    } catch (error) {
      const failure = describe(error)
      if (failure.kind === 'invalid-action') return json(400, { ok: false, error: failure })
      if (
        failure.kind === 'busy' ||
        failure.kind === 'helpers-running' ||
        failure.kind === 'base-unavailable' ||
        failure.kind === 'home-unwritable'
      ) {
        return json(409, { ok: false, error: failure })
      }
      return json(500, { ok: false, error: failure })
    }
  }

  return { status, install }
}
