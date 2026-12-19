import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import manifest from '../plugin.json' with { type: 'json' }
import { buildMarketplace } from './buildMarketplace.js'

const dist = path.resolve(import.meta.dirname, '../dist')
await mkdir(dist, { recursive: true })
// Build from scratch so obsolete files from local development cannot enter a release.
const staging = await mkdtemp(path.join(dist, 'package-'))
try {
  await buildMarketplace(staging)
  const zip = path.join(dist, manifest.name + '-v' + manifest.version + '.zip')
  execFileSync('python', ['-m', 'zipfile', '-c', zip, '.agents', 'plugins'], {
    cwd: staging, stdio: 'inherit', windowsHide: true,
  })
  console.log(zip)
} finally {
  await rm(staging, { recursive: true, force: true })
}
