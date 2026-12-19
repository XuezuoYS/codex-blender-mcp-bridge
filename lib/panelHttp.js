// Only the standalone web server needs Node's HTTP Request/Response implementation.
export function json(status, body) {
  return { status, body }
}

export async function asResponse(result) {
  const { status, body } = await result
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

export async function postJson(request, action) {
  if (request.method !== 'POST') return asResponse(json(405, { ok: false, error: { kind: 'method', message: 'Use POST.' } }))
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    return asResponse(json(415, { ok: false, error: { kind: 'content-type', message: 'Send application/json.' } }))
  }
  let text
  try { text = await request.text() }
  catch { return asResponse(json(400, { ok: false, error: { kind: 'body', message: 'Could not read the request body.' } })) }
  return asResponse(action(text, request.signal))
}
