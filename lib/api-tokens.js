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
  return {
    id: rec.id,
    label: rec.label || '',
    createdAt: rec.createdAt || null,
    expiresAt: rec.expiresAt || null,
    lastUsedAt: rec.lastUsedAt || null,
    expired: !!rec.expiresAt && Date.parse(rec.expiresAt) < Date.now(),
  }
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
  if (!user?.name) throw new TokenError('Not signed in.', 401)
  const kv = getKv()
  let username, sv
  if (user.builtIn) {
    if (!builtInFingerprint() || user.username !== builtInUsername()) throw new TokenError('The built-in admin account is not configured.', 403)
    username = builtInUsername(); sv = fpTag()
  } else {
    const profile = await kv.hgetall(`user:${user.name}`)
    if (!profile || !Object.keys(profile).length) throw new TokenError('Account not found.', 404)
    username = profile.username || ''; sv = Number(profile.sessV) || 0
  }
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
    ...(user.builtIn ? { builtIn: 'yes' } : {}),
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

// The raw `Authorization: Bearer ptm_…` value → { user, tokenId } or null.
// Fails closed: anything unreadable is "not signed in".
async function verifyToken(raw) {
  if (typeof raw !== 'string' || !TOKEN_RE.test(raw)) return null
  const kv = getKv()
  let rec, profile
  try {
    rec = await kv.hgetall(recordKey(hashOf(raw)))
    if (!rec || !rec.id || !rec.name) return null
    if (!rec.expiresAt || Date.parse(rec.expiresAt) < Date.now()) return null
    if (rec.builtIn === 'yes') {
      // The env account: still configured, same username, same credential.
      if (!builtInFingerprint() || String(rec.sv) !== fpTag() || rec.username !== builtInUsername()) return null
      touch(kv, raw, rec)
      return {
        tokenId: rec.id,
        user: { name: rec.name, username: rec.username, isAdmin: true, role: 'superadmin', isLead: true, builtIn: true, sv: builtInFingerprint(), via: 'mcp' },
      }
    }
    profile = await kv.hgetall(`user:${rec.name}`)
  } catch {
    return null
  }
  if (!profile || !Object.keys(profile).length) return null // deleted or renamed
  if (String(profile.username || '') !== String(rec.username || '')) return null
  if ((Number(profile.sessV) || 0) !== (Number(rec.sv) || 0)) return null // password changed

  touch(kv, raw, rec)
  const role = profile.role || ''
  return {
    tokenId: rec.id,
    // The same shape lib/session-live.js gives a cookie session — what handlers read.
    user: {
      name: rec.name,
      username: rec.username,
      role,
      isAdmin: role === 'admin' || role === 'superadmin',
      isLead: isLeadRole(role),
      sv: Number(profile.sessV) || 0,
      via: 'mcp',
    },
  }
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
  createToken, listTokens, revokeToken, revokeAllTokens, verifyToken, overRateLimit, bearerOf,
  TokenError, EXPIRY_DAYS, DEFAULT_DAYS, MAX_TOKENS, RATE_PER_MINUTE,
}
