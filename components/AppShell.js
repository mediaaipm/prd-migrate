'use client'

import { createContext, useContext, useState, useEffect } from 'react'
import { forgetReads } from '../lib/api-fetch'
import SyncStatus from './SyncStatus'

// The client half of the root layout (what pages/_app.js was): asks the server who is
// signed in, shows the login screen otherwise, and mounts SyncStatus once. Pages read
// the signed-in user with useCurrentUser() — the App Router has no page props to pass
// it through.
const CurrentUserContext = createContext(null)

export function useCurrentUser() {
  return useContext(CurrentUserContext)
}

function LoginScreen({ onLogin }) {
  const [form, setForm] = useState({ username: '', password: '' })
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [accountOptions, setAccountOptions] = useState(null)

  async function attemptLogin(selectedName) {
    setError('')
    setLoading(true)
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: form.username, password: form.password, selectedName }),
      })
      const data = await res.json()
      if (res.ok && data.ok) {
        // The session cookie is already set by the response; onLogin caches the
        // profile for display. Reads remembered for the previous account go.
        forgetReads()
        onLogin(data.user)
      } else if (res.ok && data.chooseAccount) {
        setAccountOptions(data.options)
      } else {
        setError(data.error || 'Invalid username or password.')
      }
    } catch {
      setError('Login failed. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  function handleSubmit(e) {
    e.preventDefault()
    attemptLogin()
  }

  return (
    // No background here — body already paints --bg, and an opaque fill would hide
    // the ambient dot lattice on the one screen with room for it.
    <main className="login-screen">
      <form className="login-card" onSubmit={handleSubmit} aria-labelledby="login-title">
        <div className="login-brand">
          <img src="/bird-sm.png" alt="" width={36} height={36} className="login-logo" />
          <div>
            <div className="login-brand-name">Sanatan Sansaar</div>
            <div className="login-brand-sub">Task Manager</div>
          </div>
        </div>
        {accountOptions ? (
          <>
            <h1 id="login-title" className="login-title">Choose an account</h1>
            <p className="login-sub">This username has more than one account. Sign in as:</p>
            <div className="login-accounts">
              {accountOptions.map(opt => (
                <button
                  key={opt.name}
                  type="button"
                  className="login-account"
                  disabled={loading}
                  onClick={() => attemptLogin(opt.name)}
                >
                  <span className="login-account-avatar" aria-hidden="true">{String(opt.name || '?').charAt(0).toUpperCase()}</span>
                  <span className="login-account-text">
                    <strong>{opt.name}</strong>
                    <span>{opt.role || 'user'}</span>
                  </span>
                </button>
              ))}
            </div>
            {error && <p className="login-error" role="alert">{error}</p>}
            <button
              type="button"
              className="btn-ghost"
              disabled={loading}
              onClick={() => { setAccountOptions(null); setError('') }}
            >
              Back
            </button>
          </>
        ) : (
          <>
            <h1 id="login-title" className="login-title">Sign in</h1>
            <label className="login-field">
              <span>Username</span>
              <input
                className="form-input"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                value={form.username}
                onChange={e => setForm(f => ({ ...f, username: e.target.value }))}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? 'login-error' : undefined}
                autoFocus
                required
              />
            </label>
            <label className="login-field">
              <span>Password</span>
              <input
                className="form-input"
                type="password"
                autoComplete="current-password"
                value={form.password}
                onChange={e => setForm(f => ({ ...f, password: e.target.value }))}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? 'login-error' : undefined}
                required
              />
            </label>
            {error && <p id="login-error" className="login-error" role="alert">{error}</p>}
            <button className="btn-primary login-submit" type="submit" disabled={loading}>
              {loading ? 'Signing in…' : 'Sign in'}
            </button>
          </>
        )}
      </form>
    </main>
  )
}

export default function AppShell({ children }) {
  const [authed, setAuthed] = useState(null)
  const [currentUser, setCurrentUser] = useState(null)

  // The session lives in an HttpOnly cookie the page cannot read, so the server is
  // asked who we are. `ss_auth` survives only as a display cache for components
  // that read the current user synchronously (Nav, permission-gated UI) — it is
  // never proof of anything, and gets rewritten from the server's answer.
  useEffect(() => {
    let alive = true
    fetch('/api/auth/me', { credentials: 'same-origin' })
      .then(async res => {
        if (!alive) return
        if (res.ok) {
          const data = await res.json()
          try { localStorage.setItem('ss_auth', JSON.stringify(data.user)) } catch {}
          setCurrentUser(data.user)
          setAuthed(true)
        } else {
          try { localStorage.removeItem('ss_auth') } catch {}
          setAuthed(false)
        }
      })
      .catch(() => {
        // Network failure, not a rejected session — keep any cached profile so a
        // blip doesn't bounce the user to the login screen. Writes still 401.
        if (!alive) return
        try {
          const raw = localStorage.getItem('ss_auth')
          if (raw && raw !== '1') { setCurrentUser(JSON.parse(raw)); setAuthed(true); return }
        } catch {}
        setAuthed(false)
      })
    return () => { alive = false }
  }, [])

  function handleLogin(user) {
    try { localStorage.setItem('ss_auth', JSON.stringify(user)) } catch {}
    setCurrentUser(user)
    setAuthed(true)
  }

  if (authed === null) return null
  if (!authed) return <LoginScreen onLogin={handleLogin} />
  return (
    <>
      <CurrentUserContext.Provider value={currentUser}>{children}</CurrentUserContext.Provider>
      {/* Owns the unsaved-work guard and is the only surface for a failed write. */}
      <SyncStatus />
    </>
  )
}
