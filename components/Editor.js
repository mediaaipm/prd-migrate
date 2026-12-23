import { useEffect, useState, useCallback } from 'react'
import { enqueue } from '../lib/submit-queue'
import { apiFetch } from '../lib/api-fetch'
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

export default function Editor({ slug, version, proposalId, label }) {
  const [content, setContent] = useState('')
  // What the server holds (as far as this page knows) — the yardstick for "unsaved".
  const [savedContent, setSavedContent] = useState('')
  // 'loading' | 'ready' | 'error'. Until the content has loaded, the textarea is
  // read-only and Save is off: saving an empty box over a version that merely failed
  // to load would wipe it.
  const [loadState, setLoadState] = useState('loading')
  const [justSaved, setJustSaved] = useState(false)

  useEffect(() => {
    setContent('')
    setSavedContent('')
    setJustSaved(false)
    if (!slug) return
    setLoadState('loading')
    let alive = true

    const url = proposalId
      ? `/api/projects/${slug}/proposals/${proposalId}`
      : `/api/projects/${slug}/versions/${version}`

    apiFetch(url)
      .then(r => r.ok ? r.json() : null)
      .then(data => {
        if (!alive) return
        if (!data) { setLoadState('error'); return }
        setContent(data.content || '')
        setSavedContent(data.content || '')
        setLoadState('ready')
      })
      .catch(() => { if (alive) setLoadState('error') })
    return () => { alive = false }
  }, [slug, version, proposalId])

  const dirty = loadState === 'ready' && content !== savedContent
  const canSave = loadState === 'ready' && (!!version || !!proposalId) && dirty

  const save = useCallback(() => {
    if (!canSave) return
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
    setSavedContent(content)
    setJustSaved(true)
  }, [slug, version, proposalId, content, canSave])

  // Cmd/Ctrl+S saves instead of opening the browser's "Save page" dialog.
  useEffect(() => {
    const onKey = e => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault()
        save()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [save])

  // Closing or reloading the tab with unsaved typing asks first. (Queued saves are
  // guarded separately by SyncStatus.)
  useEffect(() => {
    if (!dirty) return
    const onUnload = e => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', onUnload)
    return () => window.removeEventListener('beforeunload', onUnload)
  }, [dirty])

  const status = loadState === 'loading' ? 'Loading…'
    : loadState === 'error' ? 'Couldn’t load this version — reload the page to try again.'
    : dirty ? 'Unsaved changes'
    : justSaved ? 'Saved' : ''
  const statusClass = loadState === 'error' ? 'error' : (!dirty && justSaved) ? 'success' : ''

  return (
    <>
      <div className="editor-toolbar">
        {label && <span className="editor-path-label">{label}</span>}
        <span className={`editor-status ${statusClass}`} role="status" aria-live="polite">{status}</span>
        <span className="editor-shortcut" aria-hidden="true">⌘/Ctrl + S</span>
        <SubmitButton className="btn-primary" onClick={save} disabled={!canSave}>
          Save
        </SubmitButton>
      </div>

      <div className="editor-panels">
        <div className="editor-panel">
          <div className="panel-label" id="editor-md-label">Markdown</div>
          <textarea
            className="editor-textarea"
            value={content}
            onChange={e => setContent(e.target.value)}
            placeholder={loadState === 'ready' ? 'Start writing your PRD in Markdown…' : ''}
            readOnly={loadState !== 'ready'}
            aria-busy={loadState === 'loading'}
            aria-labelledby="editor-md-label"
            spellCheck={false}
          />
        </div>

        <div className="editor-panel">
          <div className="panel-label" id="editor-preview-label">Preview</div>
          <div
            className="md-preview"
            role="region"
            aria-labelledby="editor-preview-label"
            dangerouslySetInnerHTML={{ __html: renderMarkdown(content) }}
          />
        </div>
      </div>
    </>
  )
}
