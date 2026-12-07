import { useEffect, useState, useCallback } from 'react'
import { enqueue } from '../lib/submit-queue'
import SubmitButton from './SubmitButton'

// A GFM table (header row, |---| separator, body rows) → one-line <table>. Runs on
// already-escaped text, so cell content stays escaped.
const TABLE_RE = /^(\|.*\|)[ \t]*\n\|[ \t]*:?-{2,}:?[ \t]*(?:\|[ \t]*:?-{2,}:?[ \t]*)*\|[ \t]*\n((?:\|.*\|[ \t]*(?:\n|$))*)/gm
const cells = row => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim())
function renderTable(_, head, body) {
  const th = cells(head).map(c => `<th>${c}</th>`).join('')
  const rows = body.split('\n').filter(r => r.trim()).map(r => `<tr>${cells(r).map(c => `<td>${c}</td>`).join('')}</tr>`).join('')
  return `<table><thead><tr>${th}</tr></thead><tbody>${rows}</tbody></table>\n`
}

function renderMarkdown(md) {
  return md
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/```(\w*)\n([\s\S]*?)```/g, '<pre><code>$2</code></pre>')
    .replace(TABLE_RE, renderTable)
    .replace(/^### (.+)$/gm, '<h3>$1</h3>')
    .replace(/^## (.+)$/gm, '<h2>$1</h2>')
    .replace(/^# (.+)$/gm, '<h1>$1</h1>')
    .replace(/^---$/gm, '<hr/>')
    .replace(/^&gt; (.+)$/gm, '<blockquote>$1</blockquote>')
    .replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/^[\-\*] (.+)$/gm, '<li>$1</li>')
    .replace(/^\d+\. (.+)$/gm, '<li>$1</li>')
    .replace(/((?:<li>.*<\/li>\n?)+)/g, '<ul>$1</ul>')
    .replace(/^(?!<[hupbcot]|<li|<pre)(.+)$/gm, '<p>$1</p>')
}

export default function Editor({ slug, version, proposalId }) {
  const [content, setContent] = useState('')
  const [status, setStatus] = useState('')

  useEffect(() => {
    setContent('')
    setStatus('')
    if (!slug) return

    const url = proposalId
      ? `/api/projects/${slug}/proposals/${proposalId}`
      : `/api/projects/${slug}/versions/${version}`

    fetch(url)
      .then(r => r.ok ? r.json() : null)
      .then(data => { if (data) setContent(data.content || '') })
      .catch(() => {})
  }, [slug, version, proposalId])

  const save = useCallback(() => {
    const url = proposalId
      ? `/api/projects/${slug}/proposals/${proposalId}`
      : `/api/projects/${slug}/versions/${version}`

    // No optimistic descriptor: the editor already holds the content it just queued,
    // and nothing else on this page reads it. Failures surface through SyncStatus.
    enqueue({
      url,
      method: 'PUT',
      body: { content },
      label: proposalId ? 'Save proposal' : `Save PRD v${version}`,
    })
    setStatus('saved')
  }, [slug, version, proposalId, content])

  const statusClass = status.startsWith('error') ? 'error' : status === 'saved' ? 'success' : ''

  return (
    <>
      <div className="editor-toolbar" style={{ borderTop: '1px solid var(--border)', borderBottom: 'none', paddingTop: 0, paddingBottom: 0, height: 40, flexShrink: 0 }}>
        <span className={`editor-status ${statusClass}`} style={{ flex: 1 }}>{status}</span>
        <SubmitButton className="btn-primary" onClick={save} disabled={!version && !proposalId}>
          Save
        </SubmitButton>
      </div>

      <div className="editor-panels">
        <div className="editor-panel">
          <div className="panel-label">Markdown</div>
          <textarea
            className="editor-textarea"
            value={content}
            onChange={e => setContent(e.target.value)}
            placeholder="Start writing your PRD in Markdown…"
            spellCheck={false}
          />
        </div>

        <div className="editor-panel">
          <div className="panel-label">Preview</div>
          <div
            className="md-preview"
            dangerouslySetInnerHTML={{ __html: renderMarkdown(content) }}
          />
        </div>
      </div>
    </>
  )
}
