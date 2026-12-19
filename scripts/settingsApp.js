// Loaded only inside the MCP Apps iframe. The standalone page uses fetch.
;(() => {
  let sequence = 0
  const pending = new Map()
  const session = Promise.withResolvers()
  const send = message => window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*')
  function request(method, params) {
    const id = ++sequence
    const job = Promise.withResolvers()
    const timeout = setTimeout(() => {
      pending.delete(id)
      job.reject(Error('设置请求超时，请重新打开设置。'))
    }, 30000)
    pending.set(id, { ...job, timeout })
    send({ id, method, params })
    return job.promise
  }
  window.addEventListener('message', event => {
    const msg = event.data
    if (event.source !== window.parent || msg?.jsonrpc !== '2.0') return
    if (msg.method === 'ui/notifications/tool-result') {
      const token = msg.params?._meta?.panelToken
      if (token) session.resolve(token)
      return
    }
    if (msg.method === 'ui/resource-teardown') {
      send({ id: msg.id, result: {} })
      return
    }
    const job = pending.get(msg.id)
    if (!job || msg.method) return
    clearTimeout(job.timeout)
    pending.delete(msg.id)
    if (msg.error) job.reject(Error(msg.error.message))
    else job.resolve(msg.result)
  })
  const ready = request('ui/initialize', {
    appInfo: { name: 'Blender Bridge', version: '1.0.0' },
    appCapabilities: {}, protocolVersion: '2026-01-26',
  }).then(() => {
    send({ method: 'ui/notifications/initialized' })
    send({ method: 'ui/notifications/size-changed', params: { height: 640 } })
    const timer = setTimeout(() => session.reject(Error('请重新打开设置。')), 12000)
    return session.promise.finally(() => clearTimeout(timer))
  })
  window.bridgePanelRequest = async (url, options = {}) => {
    const token = await ready
    const save = options.method === 'POST'
    const operation = url.endsWith('/settings') ? (save ? 'save' : 'read')
      : save ? 'install' : url.endsWith('?refresh=1') ? 'refresh' : 'environment'
    const result = await request('tools/call', {
      name: 'blender_mcp_settings_action', arguments: { token, operation, body: options.body },
    })
    if (result.isError || !result._meta) throw Error(result.content?.[0]?.text || '请重新打开设置。')
    return new Response(result._meta.body, { status: result._meta.status })
  }
})()
