const { redeemCode, getClient, publicCors } = require('../../../lib/oauth')
const { createOAuthGrant, refreshOAuthGrant, TokenError } = require('../../../lib/api-tokens')
const { logAudit } = require('../../../lib/audit-log')

// POST /api/oauth/token — authorization_code (PKCE S256) and refresh_token grants.
// Public clients: client_id identifies, PKCE / the single-use refresh token prove.
export default async function handler(req, res) {
  if (publicCors(req, res)) return
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Pragma', 'no-cache')
  if (req.method !== 'POST') return res.status(405).json({ error: 'invalid_request', error_description: 'Use POST.' })
  const b = typeof req.body === 'object' && req.body ? req.body : {}
  const fail = (status, error, error_description) => res.status(status).json({ error, error_description })

  const client = await getClient(b.client_id)
  if (!client) return fail(401, 'invalid_client', 'Unknown client_id.')

  if (b.grant_type === 'authorization_code') {
    const who = await redeemCode({ code: b.code, clientId: client.id, redirectUri: String(b.redirect_uri || ''), verifier: b.code_verifier })
    if (!who) return fail(400, 'invalid_grant', 'The code is invalid, expired, already used, or the PKCE verifier does not match.')
    try {
      const out = await createOAuthGrant(who, { clientId: client.id, clientName: client.name })
      await logAudit(req, 'oauth_connect', 'auth', { client: client.name, clientId: client.id }, { name: who.name, username: who.username })
      return res.status(200).json({ ...out, scope: 'mcp' })
    } catch (e) {
      if (e instanceof TokenError) return fail(400, 'invalid_grant', e.message)
      throw e
    }
  }
  if (b.grant_type === 'refresh_token') {
    const out = await refreshOAuthGrant(b.refresh_token, client.id)
    if (!out) return fail(400, 'invalid_grant', 'The refresh token is invalid, expired or revoked. Connect again.')
    return res.status(200).json({ ...out, scope: 'mcp' })
  }
  return fail(400, 'unsupported_grant_type', 'Use authorization_code or refresh_token.')
}
