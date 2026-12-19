/**
 * Helper catalog and runner tests. The runner test uses the local Python and
 * a pure-Python helper, so no Blender or third-party packages are needed.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { buildHelperCommand, getHelper, listHelpers, validateHelperArgs } from '../lib/helperCatalog.js'
import { runBlenderHelper, runPythonHelper } from '../lib/helperRunner.js'
import { ensureTaskDir } from '../lib/taskDir.js'
import { findTestPython } from './support/testPython.js'

const HELPERS_DIR = path.resolve('helpers')

test('catalog has 26 helpers, 23 regular and 3 maintenance', () => {
  const all = listHelpers(true)
  assert.equal(all.length, 26)
  assert.equal(listHelpers(false).length, 23)
  assert.deepEqual(
    listHelpers(false).filter((helper) => helper.maintenance).map((helper) => helper.name),
    [],
  )
  assert.deepEqual(
    all.filter((helper) => helper.maintenance).map((helper) => helper.name).sort(),
    ['release-readiness-check', 'sanitize-skill-contributions', 'skill-graph-audit'],
  )
  assert.ok(all.every((helper) => existsSync(path.join(HELPERS_DIR, helper.script))))
  assert.equal(all.filter((helper) => helper.runtime === 'blender').map((helper) => helper.name)[0], 'surface-texture-coverage-audit')
})

test('helper argument validation rejects unknown, missing and mistyped values', () => {
  const helper = /** @type {import('../lib/helperCatalog.js').HelperSpec} */ (getHelper('atlas-region-detector'))
  assert.throws(() => validateHelperArgs(helper, { nope: 1 }), /Unknown parameter/)
  assert.throws(() => validateHelperArgs(helper, {}), /Missing required parameter "image"/)
  assert.throws(() => validateHelperArgs(helper, { image: 'a.png', out: 'b.json', 'min-area': 'big' }), /must be integer/)
})

test('outputs default into the task directory and arrays become repeated flags', async () => {
  const helper = /** @type {import('../lib/helperCatalog.js').HelperSpec} */ (getHelper('animation-contact-sheet'))
  const { argv, outputs } = await buildHelperCommand(helper, { frames: ['a.png', 'b.png'] }, path.join(await mkdtemp(path.join(os.tmpdir(), 'bridge-')), '.codex-blender-lamp'))
  assert.ok(argv.includes('--frames'))
  assert.ok(argv.includes('a.png'))
  assert.ok(argv.includes('b.png'))
  assert.equal(outputs.length, 2)
  for (const output of outputs) assert.match(output.path, /[\\/]\.codex-blender-lamp[\\/]outputs[\\/]/)
})

test('boolean flags are emitted only when true', async () => {
  const helper = /** @type {import('../lib/helperCatalog.js').HelperSpec} */ (getHelper('segment-source-parts'))
  const taskDir = path.join(await mkdtemp(path.join(os.tmpdir(), 'bridge-')), '.codex-blender-lamp')
  const off = await buildHelperCommand(helper, { image: 'a.png', 'out-dir': 'parts', watershed: false }, taskDir)
  assert.equal(off.argv.includes('--watershed'), false)
  const on = await buildHelperCommand(helper, { image: 'a.png', 'out-dir': 'parts', watershed: true }, taskDir)
  assert.equal(on.argv.includes('--watershed'), true)
})

test('hand-written wireframe analyzer arguments are positional', async () => {
  const helper = /** @type {import('../lib/helperCatalog.js').HelperSpec} */ (getHelper('wireframe-analyzer'))
  const taskDir = path.join(await mkdtemp(path.join(os.tmpdir(), 'bridge-')), '.codex-blender-lamp')
  const { argv, outputs } = await buildHelperCommand(helper, { image: 'a.png' }, taskDir)
  assert.equal(argv[0], 'a.png')
  assert.match(argv[1], /[\\/]outputs[\\/]wireframe-analyzer-output\.json$/)
  assert.equal(outputs.length, 1)
})

test('positional image lists are spread in order', async () => {
  const helper = /** @type {import('../lib/helperCatalog.js').HelperSpec} */ (getHelper('register-orthographic-views'))
  const { argv } = await buildHelperCommand(
    helper,
    { images: ['a.png', 'b.png'] },
    path.join(await mkdtemp(path.join(os.tmpdir(), 'bridge-')), '.codex-blender-lamp'),
  )
  assert.equal(argv[0], 'a.png')
  assert.equal(argv[1], 'b.png')
  assert.ok(argv.includes('--out'))
})

test('option-like helper values are refused before argv is built', async () => {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-helper-'))
  const transition = /** @type {import('../lib/helperCatalog.js').HelperSpec} */ (getHelper('texture-transition-plan'))
  await assert.rejects(
    buildHelperCommand(transition, { images: ['a.png'], names: ['--out', 'C:/evil.json'] }, taskDir),
    /must not start with "-"/,
  )
  const atlas = /** @type {import('../lib/helperCatalog.js').HelperSpec} */ (getHelper('atlas-region-detector'))
  await assert.rejects(
    buildHelperCommand(atlas, { image: 'a.png', out: 'o.json', mode: '--out' }, taskDir),
    /must not start with "-"/,
  )
  const wireframe = /** @type {import('../lib/helperCatalog.js').HelperSpec} */ (getHelper('wireframe-analyzer'))
  await assert.rejects(buildHelperCommand(wireframe, { image: '--out' }, taskDir), /must not start with "-"/)
})

test('negative numeric helper values are allowed', async () => {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-helper-'))
  const helper = /** @type {import('../lib/helperCatalog.js').HelperSpec} */ (getHelper('atlas-region-detector'))
  const { argv } = await buildHelperCommand(helper, { image: 'a.png', out: 'o.json', 'min-area': -1 }, taskDir)
  assert.equal(argv[argv.indexOf('--min-area') + 1], '-1')
})

test('out-dir parameters get a default under the task directory', async () => {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-helper-'))
  for (const name of ['seeded-part-masks', 'segment-source-parts']) {
    const helper = /** @type {import('../lib/helperCatalog.js').HelperSpec} */ (getHelper(name))
    const args = name === 'seeded-part-masks' ? { manifest: 'm.json' } : { image: 'a.png' }
    const { argv, outputs } = await buildHelperCommand(helper, args, taskDir)
    assert.ok(argv.includes('--out-dir'))
    const outDir = outputs.find((output) => output.kind === 'out-dir')
    assert.ok(outDir)
    assert.ok(outDir.path.startsWith(taskDir))
    assert.ok(existsSync(outDir.path))
  }
})

test('multiview helper exposes per-view inputs and writes overlays into the task dir', async () => {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-helper-'))
  const helper = /** @type {import('../lib/helperCatalog.js').HelperSpec} */ (getHelper('multiview-fit-report'))
  const { argv, outputs } = await buildHelperCommand(
    helper,
    { 'front-template': 'ref.png', 'front-render': 'render.png' },
    taskDir,
  )
  assert.ok(argv.includes('--front-template'))
  assert.ok(argv.includes('--front-render'))
  const overlay = outputs.find((output) => output.param === 'overlay-dir')
  assert.ok(overlay)
  assert.equal(overlay.kind, 'out-dir')
  assert.ok(overlay.path.startsWith(taskDir))
})

test('a failed Python helper keeps stderr in the error', async (t) => {
  const python = await findTestPython()
  if (python === null) {
    t.skip('no local Python 3.10+ interpreter')
    return
  }
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-helper-'))
  const workspaceDir = path.join(root, 'workspace')
  const blendDir = path.join(root, 'project')
  await mkdir(workspaceDir, { recursive: true })
  await mkdir(blendDir, { recursive: true })
  await writeFile(path.join(workspaceDir, 'bad.json'), 'not json', 'utf8')
  const taskDirInfo = await ensureTaskDir({ root: blendDir, task: 'lamp', sessionId: 's1' })
  const helper = /** @type {import('../lib/helperCatalog.js').HelperSpec} */ (getHelper('fit-repair-queue'))

  const result = await runPythonHelper({
    helper,
    args: { 'fit-report': 'bad.json', out: 'queue.json' },
    roots: { workspaceDir, blendDir, taskDir: taskDirInfo.dir },
    helpersDir: HELPERS_DIR,
    python,
    timeoutMs: 30000,
    maxOutputChars: 100000,
  })
  assert.equal(result.status, 'error')
  const error = /** @type {{ message?: string }} */ (result.error)
  assert.ok(error.message && error.message.length > 0)
})

test('a pure-Python helper runs end to end and writes inside the task directory', async (t) => {
  const python = await findTestPython()
  if (python === null) {
    t.skip('no local Python 3.10+ interpreter')
    return
  }
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-helper-'))
  const workspaceDir = path.join(root, 'workspace')
  const blendDir = path.join(root, 'project')
  await mkdir(workspaceDir, { recursive: true })
  await mkdir(blendDir, { recursive: true })
  const taskDirInfo = await ensureTaskDir({ root: blendDir, task: 'lamp', sessionId: 's1' })
  await writeFile(path.join(workspaceDir, 'fit.json'), '{"fit": {}}', 'utf8')

  const helper = /** @type {import('../lib/helperCatalog.js').HelperSpec} */ (getHelper('fit-repair-queue'))
  const result = await runPythonHelper({
    helper,
    args: { 'fit-report': 'fit.json', out: 'queue.json' },
    roots: { workspaceDir, blendDir, taskDir: taskDirInfo.dir },
    helpersDir: HELPERS_DIR,
    python,
    timeoutMs: 30000,
    maxOutputChars: 100000,
  })
  assert.equal(result.status, 'ok')
  const outputs = /** @type {{ path: string }[]} */ (result.outputs)
  assert.ok(outputs.length >= 1)
  for (const output of outputs) assert.ok(output.path.startsWith(taskDirInfo.dir))
  assert.ok(existsSync(outputs[0].path))
})

test('the Blender helper defaults to every mesh in the scene', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-helper-'))
  const taskDirInfo = await ensureTaskDir({ root, task: 'lamp', sessionId: 's1' })
  const helper = /** @type {import('../lib/helperCatalog.js').HelperSpec} */ (getHelper('surface-texture-coverage-audit'))
  /** @type {string[]} */
  const sent = []
  const send = async (/** @type {string} */ code) => {
    sent.push(code)
    if (code.includes("obj.type == 'MESH'")) {
      return { response: { status: 'ok', result: { names: ['Cube'] } } }
    }
    return {
      response: {
        status: 'ok',
        result: {
          ok: true,
          stdout: '{"schema": "surface_texture_coverage_audit.v1", "objects": [{"name": "Cube"}]}',
        },
      },
    }
  }
  const result = await runBlenderHelper({
    helper,
    args: {},
    roots: { workspaceDir: root, blendDir: '', taskDir: taskDirInfo.dir },
    helpersDir: HELPERS_DIR,
    send,
    timeoutMs: 10000,
  })
  assert.equal(result.status, 'ok')
  assert.ok(sent[0].includes("obj.type == 'MESH'"))
  assert.equal((/** @type {any} */ (result.report)).objects.length, 1)
})

test('an input outside all allowed roots is refused', async (t) => {
  const python = await findTestPython()
  if (python === null) {
    t.skip('no local Python 3.10+ interpreter')
    return
  }
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-helper-'))
  const taskDirInfo = await ensureTaskDir({ root, task: 'lamp', sessionId: 's1' })
  const helper = /** @type {import('../lib/helperCatalog.js').HelperSpec} */ (getHelper('fit-repair-queue'))
  await assert.rejects(
    runPythonHelper({
      helper,
      args: { 'fit-report': '../../escape.json', out: 'queue.json' },
      roots: { workspaceDir: path.join(root, 'workspace'), blendDir: '', taskDir: taskDirInfo.dir },
      helpersDir: HELPERS_DIR,
      python,
      timeoutMs: 30000,
      maxOutputChars: 100000,
    }),
    /outside the workspace/,
  )
})
