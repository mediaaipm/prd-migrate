// Browser-only fetch wrapper.
//
// Authentication rides on the HttpOnly `prd_session` cookie, which the browser
// attaches automatically — `credentials: 'same-origin'` is only spelled out so a
// caller passing its own options can't accidentally drop it. Nothing here sends
// identity in a header any more: the server decides who you are, not the client.
export function apiFetch(url, options = {}) {
  return fetch(url, { credentials: 'same-origin', ...options })
}

