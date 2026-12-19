import { cp, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import manifest from '../plugin.json' with { type: 'json' }
import marketplace from '../.agents/plugins/marketplace.json' with { type: 'json' }

const root = path.resolve(import.meta.dirname, '..')
export async function buildMarketplace(market) {
  const plugin = path.join(market, 'plugins', manifest.name)
  const index = path.join(market, '.agents', 'plugins')
  await mkdir(index, { recursive: true })
  await mkdir(plugin, { recursive: true })
  const files = ['plugin.json','mcp.json','server.js','icon.svg','lib','vendor','skills','helpers',
    'LICENSE','NOTICE','requirements-analysis.lock.txt','requirements-analysis.txt',
    'scripts/setupAnalysis.js','scripts/settings.js','scripts/settingsPanel.js','scripts/settingsApp.js']
  for (const file of files) {
    await cp(path.join(root, file), path.join(plugin, file), {
      recursive: true, filter: source => !['__pycache__','.git'].includes(path.basename(source)),
    })
  }
  await writeFile(path.join(plugin, 'package.json'), JSON.stringify({
    private: true, type: 'module', scripts: { settings: 'node scripts/settings.js', 'setup:helpers': 'node scripts/setupAnalysis.js' },
  }))
  await writeFile(path.join(index, 'marketplace.json'), JSON.stringify({
    name: 'blender-local', interface: { displayName: 'Blender Local' },
    plugins: [{ ...marketplace.plugins[0], source: { source: 'local', path: './plugins/' + manifest.name } }],
  }, null, 2))
}

if (import.meta.main) {
  const market = path.join(root, 'dist', 'blender-local')
  await buildMarketplace(market)
  console.log(market)
}
