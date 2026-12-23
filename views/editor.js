import dynamic from 'next/dynamic'
import { useState, useEffect } from 'react'
import { useRouter } from '../lib/router-compat'
import Link from 'next/link'
import Nav from '../components/Nav'

const Editor = dynamic(() => import('../components/Editor'), { ssr: false })

export default function Page() {
  const router = useRouter()
  const { slug, version, type, id } = router.query

  const isReady = router.isReady
  const isProposal = type === 'proposal'

  return (
    <>
      <Nav />
      {isReady && (
        <div className="editor-shell">
          <aside className="editor-sidebar">
            <div className="sidebar-header">
              {slug ? (
                <Link prefetch={false} href={`/projects/${slug}`} className="editor-back">
                  ← All versions
                </Link>
              ) : 'PRD Editor'}
            </div>
            <div className="sidebar-list">
              {slug && !isProposal && version && (
                <div className="sidebar-item active" aria-current="page">v{version}</div>
              )}
              {isProposal && id && (
                <div className="sidebar-item active" aria-current="page">Proposal · {id}</div>
              )}
            </div>
          </aside>

          <div className="editor-main">
            {slug ? (
              <Editor
                slug={slug}
                version={isProposal ? null : version}
                proposalId={isProposal ? id : null}
                label={isProposal ? `${slug} / proposal` : `${slug} / v${version}`}
              />
            ) : (
              <div className="empty-state">No version picked. Open one from a project’s Project Version page.</div>
            )}
          </div>
        </div>
      )}
    </>
  )
}
