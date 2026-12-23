import { useState, useEffect } from 'react'
import { useRouter } from '../../../lib/router-compat'
import dynamic from 'next/dynamic'
import Nav from '../../../components/Nav'
import PageHeader from '../../../components/PageHeader'
import { apiFetch } from '../../../lib/api-fetch'

const DiffViewer = dynamic(() => import('../../../components/DiffViewer'), { ssr: false })

export default function DiffPage() {
  const router = useRouter()
  const { slug, left, leftType = 'version', right } = router.query

  const [diffData, setDiffData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [viewMode, setViewMode] = useState('split')
  const [project, setProject] = useState(null)

  // Load project metadata for the selectors
  useEffect(() => {
    if (!router.isReady || !slug) return
    apiFetch(`/api/projects/${slug}`)
      .then(r => r.ok ? r.json() : null)
      .then(setProject)
  }, [router.isReady, slug])

  // Fetch diff when query params are ready
  useEffect(() => {
    if (!router.isReady || !slug || !left || !right) return
    setLoading(true)
    setError('')
    setDiffData(null)
    apiFetch(`/api/projects/${slug}/diff?left=${encodeURIComponent(left)}&leftType=${leftType}&right=${encodeURIComponent(right)}`)
      .then(r => r.ok ? r.json() : r.json().then(e => Promise.reject(e.error || 'Failed to load diff')))
      .then(data => { setDiffData(data); setLoading(false) })
      .catch(err => { setError(typeof err === 'string' ? err : 'Failed to load diff'); setLoading(false) })
  }, [router.isReady, slug, left, leftType, right])

  function navigate(newLeft, newLeftType, newRight) {
    router.push(
      `/projects/${slug}/diff?left=${encodeURIComponent(newLeft)}&leftType=${newLeftType}&right=${encodeURIComponent(newRight)}`,
      undefined,
      { shallow: true }
    )
  }

  const versions = project?.versions || []

  // Picking one side before the other is set fills the other with the latest
  // version, so the first pick always shows a comparison.
  const latest = versions[0]?.version || ''
  function handleLeftChange(e) {
    const val = e.target.value
    if (!val) return
    const isProposal = val.startsWith('prop-')
    navigate(val, isProposal ? 'proposal' : 'version', right || latest)
  }

  function handleRightChange(e) {
    const val = e.target.value
    if (!val) return
    navigate(left || latest, left ? leftType : 'version', val)
  }

  const canSwap = left && right && leftType === 'version'
  function swap() {
    if (canSwap) navigate(right, 'version', left)
  }

  return (
    <>
      <Nav projectName={project?.name} />
      <main className="page">
        <PageHeader title="Compare" subtitle="See what changed between two versions." />

        {/* Selectors */}
        {project && (
          <div className="diff-toolbar" style={{ marginBottom: 0 }}>
            <select
              className="form-input diff-select"
              aria-label="Compare from"
              value={left || ''}
              onChange={handleLeftChange}
            >
              <option value="" disabled>Select left…</option>
              {versions.length > 0 && (
                <optgroup label="Versions">
                  {versions.map(v => (
                    <option key={v.version} value={v.version}>v{v.version}</option>
                  ))}
                </optgroup>
              )}
            </select>

            <button type="button" className="btn-ghost btn-sm diff-swap" onClick={swap} disabled={!canSwap} title="Swap sides" aria-label="Swap sides">⇄</button>

            <select
              className="form-input diff-select"
              aria-label="Compare to"
              value={right || ''}
              onChange={handleRightChange}
            >
              <option value="" disabled>Select right…</option>
              {versions.map(v => (
                <option key={v.version} value={v.version}>v{v.version}</option>
              ))}
            </select>

            <div className="diff-mode-toggle" style={{ marginLeft: 'auto' }} role="group" aria-label="Layout">
              <button
                type="button"
                aria-pressed={viewMode === 'split'}
                className={`diff-mode-btn${viewMode === 'split' ? ' active' : ''}`}
                onClick={() => setViewMode('split')}
              >
                Side by side
              </button>
              <button
                type="button"
                aria-pressed={viewMode === 'unified'}
                className={`diff-mode-btn${viewMode === 'unified' ? ' active' : ''}`}
                onClick={() => setViewMode('unified')}
              >
                Unified
              </button>
            </div>
          </div>
        )}

        {/* Diff labels */}
        {diffData && (
          <div className="diff-toolbar">
            <span className="diff-label-badge">{diffData.left.label}</span>
            <span className="diff-vs">→</span>
            <span className="diff-label-badge">{diffData.right.label}</span>
            {diffData.left.date && (
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                Left: {new Date(diffData.left.date).toLocaleDateString()}
              </span>
            )}
            {diffData.right.date && (
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                Right: {new Date(diffData.right.date).toLocaleDateString()}
              </span>
            )}
          </div>
        )}

        {loading && <div className="empty-state" role="status">Loading the comparison…</div>}
        {error && <div className="empty-state" role="alert" style={{ color: 'var(--danger)' }}>{error}</div>}
        {!loading && !error && (!left || !right) && (
          <div className="empty-state">Pick two versions above to compare.</div>
        )}

        {diffData && (
          <DiffViewer
            leftContent={diffData.left.content}
            rightContent={diffData.right.content}
            leftLabel={diffData.left.label}
            rightLabel={diffData.right.label}
            viewMode={viewMode}
          />
        )}
      </main>
    </>
  )
}
