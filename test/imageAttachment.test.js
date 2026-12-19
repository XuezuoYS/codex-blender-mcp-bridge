import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, truncate, writeFile, stat } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { attachImage } from '../lib/imageAttachment.js'

async function fixture(t, large = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'imageAttachment-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = path.join(root, 'render.png')
  await writeFile(file, 'small')
  if (large) await truncate(file, 13 * 1024 * 1024)
  return file
}

test('small images are returned unchanged without probing Python', async t => {
  const image = await attachImage(await fixture(t), 'image/png')
  assert.equal(image.mimeType, 'image/png')
  assert.equal(Buffer.from(image.data, 'base64').toString(), 'small')
})

test('large renders remain on disk if no preview environment is available', async t => {
  const file = await fixture(t, true)
  const env = { status: async () => ({ usable: false }) }
  assert.equal(await attachImage(file, 'image/png', env), null)
  assert.equal((await stat(file)).size, 13 * 1024 * 1024)
})

test('cancelled preview skips the helper and leaves the original intact', async t => {
  const file = await fixture(t, true)
  const env = { status: async () => ({ usable: true, install: { state: 'idle' } }) }
  assert.equal(await attachImage(file, 'image/png', env, AbortSignal.abort()), null)
  assert.equal((await stat(file)).size, 13 * 1024 * 1024)
})
