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

test('Codex package exposes all nine MCP tools over stdio without Blender', async t => {
  const client = startClient({ ...process.env, CODEX_HOME: await temporaryHome(t) })
  try {
    const info = await client.initialize()
    assert.equal(info.serverInfo.version, manifest.version)
    assert.match(manifest.version, /^\d+\.\d+\.\d+\.\d+$/)
    const { tools } = await client.request('tools/list')
    assert.equal(new Set(tools.map(item => item.name)).size, 9)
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
