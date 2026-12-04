// OAuth 2.1 for the MCP endpoint — so each person connects an AI assistant
// (claude.ai / Claude Desktop custom connector, Claude Code, Cursor) by signing in to
// the task manager *themselves*. A connector shared across a Claude Team org then
// still acts as whoever clicked "Connect", never as the person who added it.
//
//   discovery   /.well-known/oauth-protected-resource[/api/mcp]  (RFC 9728)
//               /.well-known/oauth-authorization-server            (RFC 8414)
//               (next.config.js rewrites both to server/api/oauth/*)
//   register    POST /api/oauth/register   dynamic client registration (RFC 7591),
//               public clients only (no secret), PKCE required
//   authorize   /oauth/authorize — a page: the person signs in with the normal login,
//               sees who is asking and where the answer goes, and approves
//               (POST /api/oauth/authorize, cookie only) → one-time code
//   token       POST /api/oauth/token      authorization_code (+ PKCE S256) and
//               refresh_token grants → lib/api-tokens.js createOAuthGrant / refreshOAuthGrant
//
// Stored:  oauth-client:{id}   hash { id, name, redirectUris (JSON), createdAt }
//          oauth-code:{sha256} hash { clientId, redirectUri, challenge, name, username,
//                                     builtIn }  — 5 minutes, single use
const crypto = require('crypto')
const { Redis } = require('@upstash/redis')

let _kv
function getKv() { if (!_kv) _kv = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, enableAutoPipelining: true }); return _kv }

const CODE_TTL_S = 300
const CLIENT_TTL_S = 400 * 86400 // an unused registration is forgotten after ~a year
const MAX_REDIRECTS = 5
const REGISTER_PER_HOUR = 30 // per IP
const sha = v => crypto.createHash('sha256').update(v).digest('hex')

// The public origin. APP_URL (e.g. https://tasks.example.com) wins; otherwise the
// request's own host as the hosting proxy reports it.
function originOf(req) {
  const env = String(process.env.APP_URL || '').trim().replace(/\/+$/, '')
  if (env) return env
  const h = req.headers || {}
  const host = String(h['x-forwarded-host'] || h.host || 'localhost:3000').split(',')[0].trim()
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)
  const proto = String(h['x-forwarded-proto'] || (local ? 'http' : 'https')).split(',')[0].trim()
  return `${proto}://${host}`
}

const resourceOf = req => `${originOf(req)}/api/mcp`

function authServerMetadata(req) {
  const o = originOf(req)
  return {
    issuer: o,
    authorization_endpoint: `${o}/oauth/authorize`,
    token_endpoint: `${o}/api/oauth/token`,
    registration_endpoint: `${o}/api/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['mcp'],
  }
}

function protectedResourceMetadata(req) {
  return {
    resource: resourceOf(req),
    authorization_servers: [originOf(req)],
    bearer_methods_supported: ['header'],
    scopes_supported: ['mcp'],
    resource_name: 'Task Manager',
  }
}

// https anywhere, or http on the loopback (Claude Code / Cursor listen on localhost).
// No fragments, no credentials in the URL.
function redirectUriOk(u) {
  let url
  try { url = new URL(String(u)) } catch { return false }
  if (url.hash || url.username || url.password) return false
  if (url.protocol === 'https:') return true
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

class OAuthError extends Error {
  constructor(error, description, status = 400) { super(description); this.error = error; this.status = status }
}

async function registerClient(body, ip) {
  const kv = getKv()
  const rl = `oauth-reg:${ip}:${Math.floor(Date.now() / 3600000)}`
  const n = await kv.incr(rl)
  if (n === 1) await kv.expire(rl, 3700)
  if (n > REGISTER_PER_HOUR) throw new OAuthError('invalid_request', 'Too many registrations. Try again later.', 429)

  const uris = Array.isArray(body?.redirect_uris) ? body.redirect_uris.map(String) : []
  if (!uris.length || uris.length > MAX_REDIRECTS) throw new OAuthError('invalid_redirect_uri', `Send 1–${MAX_REDIRECTS} redirect_uris.`)
  const bad = uris.find(u => !redirectUriOk(u) || u.length > 500)
  if (bad) throw new OAuthError('invalid_redirect_uri', `Redirect URI not allowed: ${bad.slice(0, 200)} (https, or http on localhost).`)
  const method = body?.token_endpoint_auth_method || 'none'
  if (method !== 'none') throw new OAuthError('invalid_client_metadata', 'Only public clients (token_endpoint_auth_method "none") with PKCE are supported.')

  const id = `c${crypto.randomBytes(12).toString('hex')}`
  const name = String(body?.client_name || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60) || 'MCP client'
  const createdAt = new Date().toISOString()
  await kv.hset(`oauth-client:${id}`, { id, name, redirectUris: JSON.stringify(uris), createdAt })
  await kv.expire(`oauth-client:${id}`, CLIENT_TTL_S)
  return {
    client_id: id,
    client_name: name,
    redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    client_id_issued_at: Math.floor(Date.parse(createdAt) / 1000),
  }
}

async function getClient(id) {
  if (typeof id !== 'string' || !/^c[0-9a-f]{24}$/.test(id)) return null
  const c = await getKv().hgetall(`oauth-client:${id}`)
  if (!c || !c.id) return null
  let uris = c.redirectUris
  if (typeof uris === 'string') { try { uris = JSON.parse(uris) } catch { uris = [] } }
  return { id: c.id, name: c.name || 'MCP client', redirectUris: Array.isArray(uris) ? uris : [] }
}

// The checks that must pass before the person is even shown the consent screen.
// An unknown client or redirect URI is never redirected to (it may be an attacker's).
async function checkAuthorizeRequest(q) {
  const client = await getClient(q.client_id)
  if (!client) throw new OAuthError('invalid_client', 'Unknown client. Remove the connector and add it again.')
  const redirectUri = String(q.redirect_uri || '')
  if (!client.redirectUris.includes(redirectUri)) throw new OAuthError('invalid_request', 'The redirect URI does not match the registered one.')
  if (q.response_type !== 'code') throw new OAuthError('unsupported_response_type', 'Only response_type=code is supported.')
  if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(String(q.code_challenge || ''))) {
    throw new OAuthError('invalid_request', 'PKCE (code_challenge with method S256) is required.')
  }
  return { client, redirectUri }
}

function withParams(uri, params) {
  const url = new URL(uri)
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
  return url.toString()
}

// user = the cookie session user who approved.
async function issueCode(user, { client, redirectUri, challenge }) {
  const code = crypto.randomBytes(32).toString('base64url')
  const key = `oauth-code:${sha(code)}`
  await getKv().hset(key, {
    clientId: client.id, redirectUri, challenge,
    name: user.name, username: user.username || '', builtIn: user.builtIn ? 'yes' : 'no',
  })
  await getKv().expire(key, CODE_TTL_S)
  return code
}

// → { name, username, builtIn, clientId } once; null when unknown, used, or mismatched.
async function redeemCode({ code, clientId, redirectUri, verifier }) {
  if (typeof code !== 'string' || !code || code.length > 100) return null
  const kv = getKv()
  const key = `oauth-code:${sha(code)}`
  const c = await kv.hgetall(key)
  if (!c || !c.clientId) return null
  if ((await kv.del(key)) !== 1) return null // single use
  if (c.clientId !== clientId || c.redirectUri !== redirectUri) return null
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return null
  const expected = crypto.createHash('sha256').update(verifier).digest('base64url')
  const a = Buffer.from(expected), b = Buffer.from(String(c.challenge))
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null
  return { name: c.name, username: c.username, builtIn: c.builtIn === 'yes', clientId: c.clientId }
}

module.exports = {
  originOf, resourceOf, authServerMetadata, protectedResourceMetadata,
  registerClient, getClient, checkAuthorizeRequest, issueCode, redeemCode, withParams,
  OAuthError, redirectUriOk,
}

// The public OAuth endpoints carry no cookie and answer any origin (browser-based
// MCP clients call them directly). Returns true when the request was a preflight.
function publicCors(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, MCP-Protocol-Version')
  if (req.method === 'OPTIONS') { res.status(204).end(); return true }
  return false
}
module.exports.publicCors = publicCors
