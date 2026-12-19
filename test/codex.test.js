import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { startClient } from '../diagnostics/mcpClient.js'
import { createSession } from '../lib/session.js'
import { HANDSHAKE_CODE } from '../lib/handshake.js'
import { Config } from '../lib/config.js'
import manifest from '../plugin.json' with { type: 'json' }

async function temporaryHome(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bridgeTest-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('Codex package exposes Blender and settings tools over stdio without Blender', async t => {
  const client = startClient({ ...process.env, CODEX_HOME: await temporaryHome(t) })
  try {
    const info = await client.initialize()
    assert.equal(info.serverInfo.version, manifest.version)
    assert.match(manifest.version, /^\d+\.\d+\.\d+\.\d+$/)
    const { tools } = await client.request('tools/list')
    assert.equal(new Set(tools.map(item => item.name)).size, 11)
    const exec = tools.find(item => item.name === 'blender_mcp_exec')
    assert.deepEqual(exec.inputSchema.required, ['task'])
    assert.equal(exec.annotations.readOnlyHint, false)
    assert.equal((await client.call('helpers')).structuredContent.helpers.length, 23)
    for (const args of [{}, { task: 'x', readOnly: 'true' }, { task: 'x', batch: [1] }, {task: 'x', extra: 1}]) {
      assert.equal((await client.call('exec', args)).isError, true)
    }
    assert.equal((await client.call('inspect')).isError, true)
    assert.deepEqual(await client.request('ping'), {})
  } finally { client.close() }
})

test('a stale snapshot or edit cannot follow a target switch', async () => {
  let id = 1
  const sent = []
  const session = createSession(async ({ code }) => {
    sent.push(code)
    return { response: { status: 'ok', result: { bridgeTarget: [id,2,'a.blend',4,'Scene'] } } }
  })
  const status = () => session.transport({}, 'blender_mcp_status')(HANDSHAKE_CODE)
  await status()
  const send = session.transport({}, 'blender_mcp_exec')
  await send('result = {}')
  assert.match(sent.at(-1), /if _bridgeTarget != \[1,2,"a.blend",4,"Scene"\]/)
  id++
  await status()
  await assert.rejects(send('result = {}'), /status/)
  assert.equal(sent.length, 3)
})

test('lost write reply stops further sends and is never replayed', async () => {
  let calls = 0
  const session = createSession(async () => {
    if (++calls > 1) throw Error('lost reply')
    return { response: { status: 'ok', result: { bridgeTarget: [1,2,'',4,'Scene'] } } }
  })
  await session.transport({}, 'blender_mcp_status')(HANDSHAKE_CODE)
  await assert.rejects(session.transport({}, 'blender_mcp_exec')('pass'), /uncertain/)
  await assert.rejects(session.transport({}, 'blender_mcp_exec')('pass'), /status/)
  assert.equal(calls, 2)
})

test('shared lock rejects another bridge and releases on failure', async t => {
  const home = await temporaryHome(t)
  const a = createSession(), b = createSession()
  await assert.rejects(a.serialize(home, 9876, async () => {
    await assert.rejects(b.serialize(home, 9876, () => 1), /busy/)
    throw Error('write failed')
  }), /write failed/)
  assert.equal(await b.serialize(home, 9876, () => 2), 2)
})

test('malformed settings are rejected', () => {
  for (const input of [{port:70000},{port:null},{maxConcurrentSends:21},{guard:false},{snapshot:{on:'sometimes'}},{helper:{timeoutMs:1}}]) {
    assert.throws(() => Config(input))
  }
})

test('settings panel opens offline and protects saves from stale revisions and missing tokens', async t => {
  const client = startClient({ ...process.env, CODEX_HOME: await temporaryHome(t) })
  t.after(() => client.close())
  assert.ok((await client.initialize()).capabilities.resources)
  const { tools } = await client.request('tools/list')
  const uri = tools.find(tool => tool.name === 'blender_mcp_settings')._meta.ui.resourceUri
  assert.deepEqual(tools.find(tool => tool.name === 'blender_mcp_settings_action')._meta.ui.visibility, ['app'])
  assert.equal((await client.request('resources/list')).resources[0].uri, uri)
  const { contents } = await client.request('resources/read', { uri })
  const { _meta, content } = await client.call('settings')
  const token = _meta.panelToken
  assert.ok(token && !JSON.stringify(content).includes(token) && !contents[0].text.includes(token))
  assert.match(contents[0].text, /ui\/notifications\/tool-result/)
  assert.equal((await client.call('settings_action', { operation: 'read' })).isError, true)
  const call = (operation, body) => client.call('settings_action', { operation, token, body })
  const read = async () => JSON.parse((await call('read'))._meta.body)
  assert.equal((await call('environment'))._meta.status, 200)
  const snapshot = await read()
  const body = JSON.stringify({ expectedRevision: snapshot.revision, ops: [{ op: 'set', path: ['port'], value: 12345 }] })
  assert.equal((await call('save', body))._meta.status, 200)
  assert.equal((await read()).value.port, 12345)
  assert.equal((await call('save', body))._meta.status, 409)
  assert.equal((await call('save', '{}'))._meta.status, 400)
})

test('cancelled queued writes never execute and leave the next request usable', async t => {
  const home = await temporaryHome(t)
  const session = createSession()
  const abort = new AbortController()
  const first = session.serialize(home, 9876, () => abort.abort())
  const queued = session.serialize(home, 9876, () => assert.fail('cancelled write ran'), abort.signal)
  await first
  await assert.rejects(queued, { name: 'AbortError' })
  assert.equal(await session.serialize(home, 9876, () => 7), 7)
})

test('concurrent first calls share one runtime and read the same settings', async t => {
  const client = startClient({ ...process.env, CODEX_HOME: await temporaryHome(t) })
  t.after(() => client.close())
  await client.initialize()
  const { _meta: { panelToken: token } } = await client.call('settings')
  const [helpers, panel] = await Promise.all([
    client.call('helpers'), client.call('settings_action', { token, operation: 'read' }),
  ])
  assert.equal(helpers.structuredContent.helpers.length, 23)
  const body = JSON.stringify({
    expectedRevision: JSON.parse(panel._meta.body).revision,
    ops: [{ op: 'set', path: ['helper', 'enableMaintenanceHelpers'], value: true }],
  })
  assert.equal((await client.call('settings_action', { token, operation: 'save', body }))._meta.status, 200)
  assert.equal((await client.call('helpers')).structuredContent.helpers.length, 26)
})
