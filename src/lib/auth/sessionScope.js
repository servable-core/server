// What a limited session may do (cross-domain sign-in, owner's Q940 a, 2026-12-31). A `_Session` with a `scope` is limited: its access tokens carry
// the same scope, and the engine hands a route no user unless the route opened itself to such sessions and answers within that scope
// (`isOpenToLimitedSessions`, @servable/parse-server-engine src/register/route/limitedSessions/). A session without one is a full session.
//
// The scope is a plain object: `kind` names what the session is for, and every other field is a text the app compares with (`publicationId`…). It is
// written once, by the app's server, when the session is opened. Nothing here ever writes, widens or drops it: a rotated, re-delivered or rebuilt
// token reads it again from the row.
//
// A scope that is there and cannot be read is never taken for a full session: `isReadable` is then false, and nobody is signed in.

const MOST_FIELDS = 10
const MOST_CHARACTERS = 200

/**
 * @param {unknown} rawScope
 * @returns {{ isLimited: boolean, isReadable: boolean, scope: Record<string, string> | null }}
 */
export const readSessionScope = (rawScope) => {
  if (rawScope === undefined || rawScope === null) {
    return { isLimited: false, isReadable: true, scope: null }
  }
  const unreadable = { isLimited: true, isReadable: false, scope: null }
  if (typeof rawScope !== 'object' || Array.isArray(rawScope)) {
    return unreadable
  }
  const entries = Object.entries(rawScope)
  const isEveryFieldAText = entries.every(([, value]) => typeof value === 'string' && value.length > 0 && value.length <= MOST_CHARACTERS)
  if (!isEveryFieldAText || entries.length > MOST_FIELDS || !Object.prototype.hasOwnProperty.call(rawScope, 'kind')) {
    return unreadable
  }
  return { isLimited: true, isReadable: true, scope: Object.freeze(Object.fromEntries(entries)) }
}

/**
 * The scope of a `_Session` row.
 * @param {any} session
 */
export const scopeOfSession = (session) => readSessionScope(session?.get?.('scope'))

/**
 * How long a credential of this session may live: what was asked, and never past the session's own end when it is limited (a session handed over
 * from another never outlives it). A full session keeps what was asked, as before.
 * @param {{ session: any, isLimited: boolean, ttlSeconds: number, now?: number }} props
 * @returns {number} 0 or less: the session has ended.
 */
export const secondsWithinTheSession = ({ session, isLimited, ttlSeconds, now = Date.now() }) => {
  if (!isLimited) {
    return ttlSeconds
  }
  const expiresAt = session?.get?.('expiresAt')
  const endsAt = expiresAt ? new Date(expiresAt).getTime() : NaN
  // A limited session with no readable end opens nothing.
  return Number.isFinite(endsAt) ? Math.min(ttlSeconds, Math.floor((endsAt - now) / 1000)) : 0
}
