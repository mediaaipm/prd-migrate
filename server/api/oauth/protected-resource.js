const { protectedResourceMetadata, publicCors } = require('../../../lib/oauth')

// GET /.well-known/oauth-protected-resource[/api/mcp] (rewritten here by next.config.js) — RFC 9728.
export default function handler(req, res) {
  if (publicCors(req, res)) return
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).json({ error: 'Method not allowed' })
  res.setHeader('Cache-Control', 'public, max-age=300')
  res.status(200).json(protectedResourceMetadata(req))
}
