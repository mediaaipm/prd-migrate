const { getSessionUser } = require('../../../lib/session')
const { mcpAllowed } = require('../../../lib/roles')
const { logAudit } = require('../../../lib/audit-log')
const { checkAuthorizeRequest, issueCode, withParams, OAuthError } = require('../../../lib/oauth')

// The consent step of /oauth/authorize (views/oauth/authorize.js). Cookie only — the
// person approving is whoever is signed in to the task manager in this browser.
//   GET  ?client_id&redirect_uri&response_type&code_challenge&code_challenge_method
//        → { client, redirectHost, user }  (nothing is issued)
//   POST { ...same, state, approve: true|false } → { redirect } — the client's
//        redirect URI with ?code= (approve) or ?error=access_denied
// Bad client / redirect URI → 400 and never a redirect.
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store')
  const user = getSessionUser(req)
  if (!user?.name) return res.status(401).json({ error: 'Not signed in.' })
  if (!mcpAllowed(user)) return res.status(403).json({ error: 'MCP access is limited to super admins. Ask a super admin if you need it.' })
  const q = req.method === 'POST' ? (typeof req.body === 'object' && req.body ? req.body : {}) : req.query

  let checked
  try {
    checked = await checkAuthorizeRequest(q)
  } catch (e) {
    if (e instanceof OAuthError) return res.status(400).json({ error: e.message })
    throw e
  }
  const { client, redirectUri } = checked
  const redirectHost = new URL(redirectUri).host

  if (req.method === 'GET') {
    return res.status(200).json({ client: { name: client.name }, redirectHost, user: { name: user.name } })
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

  const state = typeof q.state === 'string' ? q.state.slice(0, 500) : undefined
  if (q.approve !== true) {
    return res.status(200).json({ redirect: withParams(redirectUri, { error: 'access_denied', state }) })
  }
  const code = await issueCode(user, { client, redirectUri, challenge: String(q.code_challenge) })
  await logAudit(req, 'oauth_approve', 'auth', { client: client.name, clientId: client.id, redirectHost })
  return res.status(200).json({ redirect: withParams(redirectUri, { code, state }) })
}
