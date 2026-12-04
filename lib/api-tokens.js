// Personal API tokens — the sign-in for the MCP endpoint (server/api/mcp.js) and
// nothing else. Every other API route still takes only the session cookie
// (lib/session.js); a token sent to them is ignored.
//
//   format   ptm_<43 chars base64url>  (32 random bytes). Shown once, at creation.
//   stored   only sha256(token):
//              api-token:{hash}   hash  { id, name, username, label, sv, createdAt, expiresAt, lastUsedAt }
//              api-tokens:{name}  hash  id → token hash   (the account's list, for listing/revoking)
//   checked  on every MCP request, against the account as it is *now* (same rules as
//            lib/session-live.js): the account must still exist under the same
//            username, and its `sessV` must equal the one at creation — a password
//            change (which bumps sessV) kills every token. Role and permissions are
//            read live by the handlers, so a demotion applies on the next call.
//
// OAuth grants (lib/oauth.js — the claude.ai / Claude Desktop connector sign-in) are
// tokens of the same kind, listed and revoked the same way, with three differences:
// the record carries `clientId` and `grantExpiresAt`, the access token lives 1 hour
// (`expiresAt`), and a refresh token (`oauth-refresh:{hash}`, single use, rotated on
// every refresh) swaps it for a new access token under the same id. A refresh is
// refused once the list entry is gone (revoked) or the account changed.
//
// The built-in env superadmin (no stored account) keeps its tokens in a list of its
// own (`api-tokens-builtin`, never `api-tokens:{name}` — a stored account may share the
// display name "Admin"). Its tokens are bound to the env credential's fingerprint
// (builtInFingerprint in lib/session-live.js), exactly like its cookie: changing
// SUPERADMIN_PASSWORD(_HASH) or SUPERADMIN_USERNAME kills every one of them.
const crypto = require('crypto')
const { Redis } = require('@upstash/redis')
const { isLeadRole } = require('./roles')
const { builtInFingerprint } = require('./session-live')

let _kv
function getKv() { if (!_kv) _kv = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN, enableAutoPipelining: true }); return _kv }

const PREFIX = 'ptm_'
const TOKEN_RE = /^ptm_[A-Za-z0-9_-]{43}$/
const MAX_TOKENS = 10
const EXPIRY_DAYS = [7, 30, 90, 180, 365]
const DEFAULT_DAYS = 90
const TOUCH_EVERY_MS = 5 * 60 * 1000 // lastUsedAt is written at most this often
const RATE_PER_MINUTE = 120

class TokenError extends Error {
  constructor(message, status = 400) { super(message); this.status = status }
}

const hashOf = token => crypto.createHash('sha256').update(token).digest('hex')
const recordKey = hash => `api-token:${hash}`
// Upstash deserialises values that look like numbers ("0123…" → 123), so every id and
// stored hash carries a letter prefix and is never all digits.
const HASH_TAG = 'h:'
const unTag = v => String(v || '').replace(/^h:/, '')
const listKey = name => `api-tokens:${name}`
const BUILTIN_LIST = 'api-tokens-builtin'
// The token list of a session user (cookie): the built-in admin's own, or the account's.
const listKeyOf = user => (user?.builtIn ? BUILTIN_LIST : listKey(user.name))
const builtInUsername = () => process.env.SUPERADMIN_USERNAME || 'admin'
// Prefixed: Upstash would turn an all-digit fingerprint into a number.
const fpTag = () => `f:${builtInFingerprint()}`

function publicView(rec) {
  const until = rec.grantExpiresAt || rec.expiresAt
  return {
    id: rec.id,
    label: rec.label || '',
    kind: rec.clientId ? 'oauth' : 'token',
    createdAt: rec.createdAt || null,
    expiresAt: until || null,
    lastUsedAt: rec.lastUsedAt || null,
    expired: !!until && Date.parse(until) < Date.now(),
  }
}

// What a token is bound to: the account's username + session version now (a stored
// account), or the env credential's fingerprint (the built-in admin).
async function bindingOf(user) {
  if (!user?.name) throw new TokenError('Not signed in.', 401)
  if (user.builtIn) {
    if (!builtInFingerprint() || user.username !== builtInUsername()) throw new TokenError('The built-in admin account is not configured.', 403)
    return { username: builtInUsername(), sv: fpTag(), builtIn: 'yes' }
  }
  const profile = await getKv().hgetall(`user:${user.name}`)
  if (!profile || !Object.keys(profile).length) throw new TokenError('Account not found.', 404)
  return { username: profile.username || '', sv: Number(profile.sessV) || 0 }
}

// The account's list entries with their records (internal: carries clientId).
async function entriesOf(user) {
  const kv = getKv()
  const ids = (await kv.hgetall(listKeyOf(user))) || {}
  const entries = Object.entries(ids)
  const recs = await Promise.all(entries.map(([, hash]) => kv.hgetall(recordKey(unTag(hash)))))
  return entries.map(([id, hash], i) => ({ id, hash: unTag(hash), rec: recs[i] && recs[i].id ? recs[i] : null }))
}

// user = the session user.
async function listTokens(user) {
  const kv = getKv()
  const key = listKeyOf(user)
  const ids = (await kv.hgetall(key)) || {}
  const entries = Object.entries(ids)
  const recs = await Promise.all(entries.map(([, hash]) => kv.hgetall(recordKey(unTag(hash)))))
  const out = []
  const gone = []
  entries.forEach(([id], i) => { if (recs[i] && recs[i].id) out.push(publicView(recs[i])); else gone.push(id) })
  if (gone.length) await kv.hdel(key, ...gone).catch(() => {})
  return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
}

// user = the session user (cookie). Returns { token, info } — the token is never stored.
async function createToken(user, { label, days } = {}) {
  const kv = getKv()
  const { username, sv, builtIn } = await bindingOf(user)
  const current = await listTokens(user)
  if (current.length >= MAX_TOKENS) throw new TokenError(`You already have ${MAX_TOKENS} tokens. Revoke one first.`, 409)

  const d = EXPIRY_DAYS.includes(Number(days)) ? Number(days) : DEFAULT_DAYS
  const token = PREFIX + crypto.randomBytes(32).toString('base64url')
  const hash = hashOf(token)
  const now = new Date()
  const rec = {
    id: `t${crypto.randomBytes(6).toString('hex')}`,
    name: user.name,
    username,
    label: String(label || '').trim().slice(0, 60) || 'MCP token',
    sv,
    ...(builtIn ? { builtIn } : {}),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + d * 86400000).toISOString(),
    lastUsedAt: '',
  }
  await kv.hset(recordKey(hash), rec)
  await kv.expire(recordKey(hash), d * 86400 + 86400)
  await kv.hset(listKeyOf(user), { [rec.id]: HASH_TAG + hash })
  return { token, info: publicView(rec) }
}

// user = the session user.
async function revokeToken(user, id) {
  const kv = getKv()
  const key = listKeyOf(user)
  const hash = unTag(await kv.hget(key, String(id)))
  if (!hash) return false
  await kv.del(recordKey(hash))
  await kv.hdel(key, String(id))
  return true
}

// Every token a stored account holds — on account deletion or rename.
async function revokeAllTokens(name) {
  const kv = getKv()
  const ids = (await kv.hgetall(listKey(name))) || {}
  const hashes = Object.values(ids).map(unTag)
  if (hashes.length) await kv.del(...hashes.map(recordKey))
  await kv.del(listKey(name))
}

function touch(kv, raw, rec) {
  if (!rec.lastUsedAt || Date.now() - Date.parse(rec.lastUsedAt) > TOUCH_EVERY_MS) {
    kv.hset(recordKey(hashOf(raw)), { lastUsedAt: new Date().toISOString() }).catch(() => {})
  }
}

// A token record → the user it signs in as *now*, or null (account deleted, renamed,
// password changed, env credential rotated). Fails closed.
async function userOfRecord(rec) {
  if (!rec || !rec.id || !rec.name) return null
  if (rec.builtIn === 'yes') {
    // The env account: still configured, same username, same credential.
    if (!builtInFingerprint() || String(rec.sv) !== fpTag() || rec.username !== builtInUsername()) return null
    return { name: rec.name, username: rec.username, isAdmin: true, role: 'superadmin', isLead: true, builtIn: true, sv: builtInFingerprint(), via: 'mcp' }
  }
  let profile
  try { profile = await getKv().hgetall(`user:${rec.name}`) } catch { return null }
  if (!profile || !Object.keys(profile).length) return null // deleted or renamed
  if (String(profile.username || '') !== String(rec.username || '')) return null
  if ((Number(profile.sessV) || 0) !== (Number(rec.sv) || 0)) return null // password changed
  const role = profile.role || ''
  // The same shape lib/session-live.js gives a cookie session — what handlers read.
  return {
    name: rec.name,
    username: rec.username,
    role,
    isAdmin: role === 'admin' || role === 'superadmin',
    isLead: isLeadRole(role),
    sv: Number(profile.sessV) || 0,
    via: 'mcp',
  }
}

// The raw `Authorization: Bearer ptm_…` value → { user, tokenId } or null.
// Fails closed: anything unreadable is "not signed in".
async function verifyToken(raw) {
  if (typeof raw !== 'string' || !TOKEN_RE.test(raw)) return null
  const kv = getKv()
  let rec
  try { rec = await kv.hgetall(recordKey(hashOf(raw))) } catch { return null }
  if (!rec || !rec.id || !rec.name) return null
  if (!rec.expiresAt || Date.parse(rec.expiresAt) < Date.now()) return null
  const user = await userOfRecord(rec)
  if (!user) return null
  touch(kv, raw, rec)
  return { tokenId: rec.id, user }
}

// ── OAuth grants (lib/oauth.js) ─────────────────────────────────────────────────
const ACCESS_TTL_S = 3600
const REFRESH_DAYS = 30 // sliding: every refresh starts a new 30 days
const REFRESH_PREFIX = 'ptr_'
const REFRESH_RE = /^ptr_[A-Za-z0-9_-]{43}$/
const refreshKey = hash => `oauth-refresh:${hash}`

async function issuePair(user, rec) {
  const kv = getKv()
  const access = PREFIX + crypto.randomBytes(32).toString('base64url')
  const refresh = REFRESH_PREFIX + crypto.randomBytes(32).toString('base64url')
  const now = Date.now()
  const grantExpiresAt = new Date(now + REFRESH_DAYS * 86400000).toISOString()
  const full = { ...rec, expiresAt: new Date(now + ACCESS_TTL_S * 1000).toISOString(), grantExpiresAt }
  const ttl = REFRESH_DAYS * 86400 + 86400
  await kv.hset(recordKey(hashOf(access)), full)
  await kv.expire(recordKey(hashOf(access)), ttl)
  await kv.hset(refreshKey(hashOf(refresh)), {
    tokenId: rec.id, clientId: rec.clientId, accessHash: HASH_TAG + hashOf(access),
    name: rec.name, builtIn: rec.builtIn === 'yes' ? 'yes' : 'no', expiresAt: grantExpiresAt,
  })
  await kv.expire(refreshKey(hashOf(refresh)), ttl)
  await kv.hset(listKeyOf(user), { [rec.id]: HASH_TAG + hashOf(access) })
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh }
}

// A new grant for an approved authorization code. A grant the same client already
// holds for this account is replaced (reconnecting never piles up tokens).
async function createOAuthGrant(user, { clientId, clientName }) {
  const binding = await bindingOf(user)
  const entries = await entriesOf(user)
  for (const e of entries) if (e.rec && e.rec.clientId === clientId) await revokeToken(user, e.id)
  const live = entries.filter(e => e.rec && e.rec.clientId !== clientId)
  if (live.length >= MAX_TOKENS) throw new TokenError(`You already have ${MAX_TOKENS} tokens/connections. Revoke one first.`, 409)
  const rec = {
    id: `t${crypto.randomBytes(6).toString('hex')}`,
    name: user.name,
    username: binding.username,
    label: String(clientName || 'AI connector').trim().slice(0, 60),
    sv: binding.sv,
    ...(binding.builtIn ? { builtIn: 'yes' } : {}),
    clientId,
    createdAt: new Date().toISOString(),
    lastUsedAt: '',
  }
  return issuePair(user, rec)
}

// Refresh-token grant. Single use: the token is deleted before anything is issued, so
// a replayed (stolen) refresh token gets nothing. → token response, or null.
async function refreshOAuthGrant(raw, clientId) {
  if (typeof raw !== 'string' || !REFRESH_RE.test(raw)) return null
  const kv = getKv()
  const key = refreshKey(hashOf(raw))
  const r = await kv.hgetall(key)
  if (!r || !r.tokenId) return null
  if ((await kv.del(key)) !== 1) return null // someone else used it first
  if (r.clientId !== clientId) return null
  if (!r.expiresAt || Date.parse(r.expiresAt) < Date.now()) return null
  const owner = r.builtIn === 'yes' ? { builtIn: true, name: r.name } : { name: r.name }
  const current = unTag(await kv.hget(listKeyOf(owner), r.tokenId))
  const oldHash = unTag(r.accessHash)
  if (!current || current !== oldHash) return null // revoked or superseded
  const rec = await kv.hgetall(recordKey(oldHash))
  if (!rec || rec.id !== r.tokenId) return null
  const user = await userOfRecord(rec)
  if (!user) return null // account deleted / renamed / password changed
  await kv.del(recordKey(oldHash))
  const { expiresAt, grantExpiresAt, ...keep } = rec
  return issuePair(user, keep)
}

// Fixed one-minute window per token. True = over the limit.
async function overRateLimit(tokenId) {
  const key = `mcp-rl:${tokenId}:${Math.floor(Date.now() / 60000)}`
  try {
    const n = await getKv().incr(key)
    if (n === 1) await getKv().expire(key, 120)
    return n > RATE_PER_MINUTE
  } catch {
    return false
  }
}

function bearerOf(req) {
  const h = req.headers?.authorization || req.headers?.Authorization || ''
  const m = /^Bearer\s+(\S+)$/i.exec(String(h).trim())
  return m ? m[1] : ''
}

module.exports = {
  createOAuthGrant, refreshOAuthGrant, ACCESS_TTL_S,
  createToken, listTokens, revokeToken, revokeAllTokens, verifyToken, overRateLimit, bearerOf,
  TokenError, EXPIRY_DAYS, DEFAULT_DAYS, MAX_TOKENS, RATE_PER_MINUTE,
}
