const { getSessionUser } = require('../../../lib/session')
const { mcpAllowed } = require('../../../lib/roles')
const { logAudit } = require('../../../lib/audit-log')
const { createToken, listTokens, revokeToken, TokenError, EXPIRY_DAYS, DEFAULT_DAYS, MAX_TOKENS } = require('../../../lib/api-tokens')

// The signed-in account's personal API tokens (lib/api-tokens.js) — for the MCP
// endpoint (/api/mcp). Cookie sessions only: a token can never mint or list tokens.
//   GET                      → { tokens, expiryDays, defaultDays, max }
//   POST { label, days }     → { token, info } — the token is shown this once
//   DELETE ?id=              → revoke
export default async function handler(req, res) {
  const user = getSessionUser(req)
  if (!user?.name) return res.status(401).json({ error: 'Not signed in.' })
  res.setHeader('Cache-Control', 'no-store')

  if (req.method === 'GET') {
    return res.status(200).json({ tokens: await listTokens(user), expiryDays: EXPIRY_DAYS, defaultDays: DEFAULT_DAYS, max: MAX_TOKENS })
  }
  if (req.method === 'POST') {
    if (!mcpAllowed(user)) return res.status(403).json({ error: 'MCP access is not enabled for this account.' })
    try {
      const { token, info } = await createToken(user, req.body || {})
      await logAudit(req, 'api_token_create', 'auth', { tokenId: info.id, label: info.label, expiresAt: info.expiresAt })
      return res.status(201).json({ token, info })
    } catch (e) {
      if (e instanceof TokenError) return res.status(e.status).json({ error: e.message })
      throw e
    }
  }
  if (req.method === 'DELETE') {
    const id = typeof req.query.id === 'string' ? req.query.id : ''
    if (!id) return res.status(400).json({ error: 'id required' })
    if (!await revokeToken(user, id)) return res.status(404).json({ error: 'Token not found.' })
    await logAudit(req, 'api_token_revoke', 'auth', { tokenId: id })
    return res.status(200).json({ ok: true })
  }
  res.status(405).json({ error: 'Method not allowed' })
}
