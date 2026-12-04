/** @type {import('next').NextConfig} */
const nextConfig = {
  // MCP OAuth discovery (lib/oauth.js). Clients look under /.well-known, with or
  // without the resource path appended (/.well-known/oauth-protected-resource/api/mcp).
  async rewrites() {
    return [
      { source: '/.well-known/oauth-protected-resource', destination: '/api/oauth/protected-resource' },
      { source: '/.well-known/oauth-protected-resource/:path*', destination: '/api/oauth/protected-resource' },
      { source: '/.well-known/oauth-authorization-server', destination: '/api/oauth/server-metadata' },
      { source: '/.well-known/oauth-authorization-server/:path*', destination: '/api/oauth/server-metadata' },
    ]
  },
  // The OAuth consent page must never be framed (clickjacking an "Allow" click).
  async headers() {
    return [
      { source: '/oauth/:path*', headers: [{ key: 'X-Frame-Options', value: 'DENY' }, { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" }] },
    ]
  },
}

module.exports = nextConfig
