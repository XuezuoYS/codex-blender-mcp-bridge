const defaults = {
  host: '127.0.0.1', port: 9876, maxConcurrentSends: 5, connectTimeoutMs: 5000,
  responseTimeoutMs: 30000, captureTimeoutMs: 30000, renderTimeoutMs: 120000,
  maxResponseChars: 200000, taskRootMode: 'blendFile', taskRoot: '',
  snapshot: { enabled: true, generations: 3, on: 'adaptive', everyWrites: 10,
    onDestructive: true, compress: true, timeoutMs: 120000 },
  guard: { enabled: true }, audit: { enabled: true, storeCode: false },
  helper: { basePython: '', pipIndexUrl: '', timeoutMs: 120000,
    maxOutputChars: 200000, enableMaintenanceHelpers: false },
}

export const defaultSettings = () => structuredClone(defaults)

const limits = { port: 65535, maxConcurrentSends: 20, generations: 20, everyWrites: 100 }
function validate(data, template) {
  for (const [key, expected] of Object.entries(template)) {
    const value = data[key]
    if (value == null || typeof value !== typeof expected || Array.isArray(value)) throw Error('Invalid ' + key)
    if (typeof expected === 'object') validate(value, expected)
    if (typeof expected === 'number') {
      const min = key in limits ? 1 : key === 'connectTimeoutMs' ? 100 : 1000
      if (!Number.isSafeInteger(value) || value < min || value > (limits[key] ?? 2147483647)) throw Error('Invalid ' + key)
    }
  }
}

export function Config(input) {
  const data = { ...defaultSettings(), ...input }
  for (const key of ['snapshot', 'guard', 'helper', 'audit']) {
    if (data[key] && typeof data[key] === 'object' && !Array.isArray(data[key])) {
      data[key] = { ...defaults[key], ...data[key] }
    }
  }
  validate(data, defaults)
  if (!['workspace', 'blendFile'].includes(data.taskRootMode)) throw Error('Invalid taskRootMode')
  if (!['adaptive', 'turn', 'write'].includes(data.snapshot.on)) throw Error('Invalid snapshot cadence')
  return data
}

export function pickKnown(value, template) {
  if (template === null || typeof template !== 'object') {
    return value === undefined || value === null ? structuredClone(template) : value
  }
  if (Array.isArray(template)) {
    return Array.isArray(value) ? structuredClone(value) : structuredClone(template)
  }
  const source = value !== null && typeof value === 'object' ? value : {}
  const out = {}
  for (const key of Object.keys(template)) out[key] = pickKnown(source[key], template[key])
  return out
}
