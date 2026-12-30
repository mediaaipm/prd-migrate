const { verifyToken, overRateLimit, bearerOf, RATE_PER_MINUTE } = require('../../lib/api-tokens')
const { originOf } = require('../../lib/oauth')
const { mcpAllowed } = require('../../lib/roles')
import { listTools, callTool } from '../mcp/tools.js'

// POST /api/mcp — the task manager as an MCP server (Streamable HTTP, stateless,
// JSON responses; JSON-RPC 2.0). Tools: server/mcp/tools.js.
//
// Auth: `Authorization: Bearer ptm_…` — a personal API token (lib/api-tokens.js,
// created at /settings/tokens) or an OAuth access token (lib/oauth.js: the connector
// sign-in, each person approves for their own account). A 401 points the client at
// the OAuth discovery document. This is the ONLY route that accepts a token; the
// browser cookie is ignored here, so a page in someone's browser cannot drive it.
// The token's account is re-read on every request (deleted account, password change,
// expiry, revocation → 401) and each tool runs the app's own handlers as that account.
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const SERVER_INFO = { name: 'task-manager', title: 'Task Manager', version: '1.0.0' }
const INSTRUCTIONS = [
  'In the app\'s own screens a sub-task is simply called a "task": when a person says "task", they usually mean a sub-task under a story.',
  'Task manager: projects → stories (root tasks) → sub-tasks; sprints plan stories; epics group stories; QA reviews stories.',
  'Start with list_projects. Name tasks by key (e.g. ENG-123) or id. Use get_project for the status keys a project\'s board uses.',
  'search_tasks defaults by role — own tasks (Dev / Designer / QA), self + team (leads, managers), everyone (admins); `scope` in the reply says which. assignee "all" = everyone, "me" = only this account, or a name. When othersMatching > 0, say so and offer to search everyone.',
  'Tasks live in PRD versions. The latest version (latestVersion) is the default list: new stories go there unless a version is named; move_story_version moves a story and its sub-tasks to another version.',
  'You act as the signed-in person with their permissions: a refusal ("Not allowed: …") is the app\'s rule — report it, do not work around it.',
  'Adding a story needs the "Add user stories" right in that project (by default leads and QA; an admin can grant it per project and per person) — get_project.yourRights says what this account may do there; without it, add sub-tasks only. Devs usually cannot move a story to Done or Rework — that is a QA verdict.',
].join('\n')

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })
const body0 = req => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null)
const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result })

async function dispatch(msg, user) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg?.id, -32600, 'Invalid Request')
  }
  const isNotification = !('id' in msg)
  const { id, method, params } = msg
  if (isNotification) return null // notifications/initialized, cancelled, … — nothing to answer

  switch (method) {
    case 'initialize': {
      const asked = params?.protocolVersion
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      })
    }
    case 'ping':
      return rpcResult(id, {})
    case 'tools/list':
      return rpcResult(id, { tools: listTools() })
    case 'tools/call': {
      if (!params || typeof params.name !== 'string') return rpcError(id, -32602, 'params.name is required')
      return rpcResult(id, await callTool(params.name, params.arguments || {}, user))
    }
    case 'resources/list':
      return rpcResult(id, { resources: [] })
    case 'prompts/list':
      return rpcResult(id, { prompts: [] })
    default:
      return rpcError(id, -32601, `Method not found: ${method}`)
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).json(rpcError(null, -32000, 'Use POST. This server does not open an SSE stream.'))
  }

  const auth = await verifyToken(bearerOf(req))
  if (!auth) {
    const meta = `${originOf(req)}/.well-known/oauth-protected-resource/api/mcp`
    res.setHeader('WWW-Authenticate', `Bearer realm="task-manager", resource_metadata="${meta}"${bearerOf(req) ? ', error="invalid_token"' : ''}`)
    return res.status(401).json(rpcError(null, -32001, 'Missing, expired or revoked API token. Connect again (you will be asked to sign in), or create a token in the app under your account menu → API tokens.'))
  }
  if (!mcpAllowed(auth.user)) {
    return res.status(403).json(rpcError(body0(req)?.id, -32003, 'MCP access is not enabled for this account.'))
  }
  if (await overRateLimit(auth.tokenId)) {
    res.setHeader('Retry-After', '60')
    return res.status(429).json(rpcError(null, -32002, `Rate limit: ${RATE_PER_MINUTE} requests per minute per token.`))
  }

  const body = req.body
  if (typeof body !== 'object' || body === null) return res.status(400).json(rpcError(null, -32700, 'Parse error: send a JSON-RPC message as application/json.'))

  if (Array.isArray(body)) {
    if (!body.length) return res.status(400).json(rpcError(null, -32600, 'Empty batch'))
    const out = (await Promise.all(body.slice(0, 20).map(m => dispatch(m, auth.user)))).filter(Boolean)
    return out.length ? res.status(200).json(out) : res.status(202).end()
  }
  const out = await dispatch(body, auth.user)
  return out ? res.status(200).json(out) : res.status(202).end()
}
