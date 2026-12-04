const { registerClient, OAuthError, publicCors } = require('../../../lib/oauth')

// POST /api/oauth/register — dynamic client registration (RFC 7591). Registering
// grants nothing: every connection still needs a person to sign in and approve.
export default async function handler(req, res) {
  if (publicCors(req, res)) return
  if (req.method !== 'POST') return res.status(405).json({ error: 'invalid_request', error_description: 'Use POST.' })
  res.setHeader('Cache-Control', 'no-store')
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim()
  try {
    return res.status(201).json(await registerClient(typeof req.body === 'object' ? req.body : {}, ip))
  } catch (e) {
    if (e instanceof OAuthError) return res.status(e.status).json({ error: e.error, error_description: e.message })
    throw e
  }
}
