import { readFile, stat } from 'node:fs/promises'
import { runProcess } from './pythonRuntime.js'

const inlineLimit = 12 * 1024 * 1024
const previewCode = `import base64, io, sys
from PIL import Image
with Image.open(sys.argv[1]) as image:
    if image.width * image.height > 64000000:
        sys.exit(1)
    image.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    image.convert("RGB").save(buf, format="JPEG", quality=90)
    print(base64.b64encode(buf.getvalue()).decode("ascii"))
`

// Keep the original on disk. Only the optional MCP preview is downsampled.
export async function attachImage(file, mimeType, helperEnv, signal) {
  if ((await stat(file)).size <= inlineLimit) {
    return { type: 'image', mimeType, data: (await readFile(file, { signal })).toString('base64') }
  }
  const env = await helperEnv.status()
  if (!env.usable || env.install.state === 'running' || signal?.aborted) return null
  helperEnv.beginHelper()
  try {
    const result = await runProcess(env.venvPython, ['-I', '-c', previewCode, file], {
      timeoutMs: 15000, maxOutputChars: 6 * 1024 * 1024, signal,
    })
    const data = result.stdout.trim()
    if (result.code !== 0 || result.timedOut || result.aborted || !data.startsWith('/9j/') ||
        !Buffer.from(data, 'base64').subarray(-2).equals(Buffer.from([255, 217]))) return null
    return { type: 'image', mimeType: 'image/jpeg', data }
  } finally {
    helperEnv.endHelper()
  }
}
