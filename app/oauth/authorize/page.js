'use client'

// Renders views/oauth/authorize.js with the signed-in user (the login screen in
// AppShell comes first when nobody is signed in; the URL and its query survive it).
import { Suspense } from 'react'
import View from '../../../views/oauth/authorize.js'
import { useCurrentUser } from '../../../components/AppShell.js'

export default function Page() {
  const currentUser = useCurrentUser()
  return (
    <Suspense fallback={null}>
      <View currentUser={currentUser} />
    </Suspense>
  )
}
