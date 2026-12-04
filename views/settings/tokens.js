import Nav from '../../components/Nav'
import PageHeader from '../../components/PageHeader'
import McpTokens from '../../components/McpTokens'

// MCP (/settings/tokens) — account menu → API tokens (MCP). The token list and
// setup live in components/McpTokens.js (also on the person's own profile page).
export default function ApiTokens() {
  return (
    <>
      <Nav />
      <main className="page">
        <PageHeader title="MCP — connect an AI assistant" subtitle="Connect Claude (each person signs in with their own account) or create a personal token. The assistant works as you, with your permissions." />
        <McpTokens />
      </main>
    </>
  )
}
