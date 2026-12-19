import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { startClient } from './mcpClient.js'
import manifest from '../plugin.json' with { type: 'json' }
import market from '../.agents/plugins/marketplace.json' with { type: 'json' }

const root = path.resolve(import.meta.dirname, '..')
const temp = await mkdtemp(path.join(tmpdir(), 'bridgeInstall-'))
const archive = process.argv.includes('--archive')
const repo = path.join(temp, 'clean repo')
const home = path.join(temp, 'home')
const env = { ...process.env, CODEX_HOME: home }
const run = (command, args, cwd) => execFileSync(command, args, {
  env, cwd, encoding: 'utf8', windowsHide: true, timeout: 30000,
})

try {
  await mkdir(home)
  const catalog = '.agents/plugins/marketplace.json'
  if (archive) {
    const zip = path.join(root, 'dist', manifest.name + '-v' + manifest.version + '.zip')
    run('python', ['-m', 'zipfile', '-e', zip, repo], root)
  } else {
    const files = run('git', ['ls-files', '-z'], root).split('\0').filter(Boolean)
    // Include new runtime modules under development without copying unrelated local files.
    const modules = run('git', ['ls-files', '-z', '--others', '--exclude-standard', '--', 'lib/*.js', 'scripts/*.js'], root)
      .split('\0').filter(Boolean)
    assert.equal(run('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', '.agents/'], root).trim(), catalog)
    for (const file of new Set([...files, ...modules, catalog])) {
      const dest = path.join(repo, file)
      await mkdir(path.dirname(dest), { recursive: true })
      await copyFile(path.join(root, file), dest)
    }
  }
  const marketName = archive ? 'blender-local' : market.name
  const index = JSON.parse(await readFile(path.join(repo, catalog), 'utf8'))
  assert.equal(index.name, marketName)
  assert.equal(index.plugins[0].name, manifest.name)
  run('codex', ['plugin', 'marketplace', 'add', '.'], repo)
  run('codex', ['plugin', 'add', manifest.name + '@' + marketName], repo)
  const installed = path.join(home, 'plugins', 'cache', marketName, manifest.name, manifest.version)
  const config = JSON.parse(await readFile(path.join(installed, 'mcp.json'), 'utf8'))
  const { command, args } = config.mcpServers.blender
  assert.equal(command, 'node')
  assert.deepEqual(args, ['${PLUGIN_ROOT}/server.js'])
  await readFile(path.join(installed, 'skills/blender-live-session/SKILL.md'))
  const client = startClient(env, path.join(installed, 'server.js'))
  try {
    assert.equal((await client.initialize()).serverInfo.version, manifest.version)
    const { tools } = await client.request('tools/list')
    assert.equal(tools.length, 11)
    const uri = tools.find(tool => tool.name === 'blender_mcp_settings')._meta.ui.resourceUri
    const { contents } = await client.request('resources/read', { uri })
    assert.match(contents[0].text, /ui\/initialize/)
    assert.equal((await client.call('helpers')).structuredContent.helpers.length, 23)
    console.log(manifest.version, 'installed with 9 Blender tools, settings panel and 23 helpers')
    if (process.argv.includes('--offline')) {
      const status = await client.call('status')
      console.log(status.content[0].text.slice(0, 250))
      assert.equal(status.isError, true)
      assert.match(status.content[0].text, /port-not-listening/)
      assert.match(status.content[0].text, /Open Blender/)
      assert.deepEqual(await client.request('ping'), {})
    }
  } finally { client.close() }
} finally {
  await rm(temp, { recursive: true, force: true, maxRetries: 5 })
}
