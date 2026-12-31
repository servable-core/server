import resolveAuthConfig from '../../../../../lib/auth/authConfig.js'
import { verifyAccessToken } from '../../../../../lib/auth/tokenRotation.js'
import { readSessionScope } from '../../../../../lib/auth/sessionScope.js'
import {
  hashedSessionTokenOf,
  sessionUserCacheOfThisProcess,
  userFromSnapshot,
  userSnapshotOf,
} from '../../../../../lib/sessionUserCache/index.js'
import { recordTheSessionResolution } from '../../../../../lib/sessionUserCache/sessionSignals.js'

export default async ({
  request,
}) => {
  // Bearer access token (new, short-lived JWT) takes priority when present and configured -
  // it's self-contained (no _Session lookup needed) and is what a client sends once it has
  // completed at least one refresh. AUTH_JWT_SECRET being unset means this deployment hasn't
  // opted into access tokens at all; falling through to the legacy cookie keeps every existing
  // app working with zero config changes.
  const authConfig = resolveAuthConfig()
  if (authConfig.jwtSecret) {
    const authHeader = request.headers?.['authorization'] || ''
    const match = authHeader.match(/^Bearer\s+(.+)$/i)
    if (match) {
      const decoded = verifyAccessToken({ token: match[1], secret: authConfig.jwtSecret })
      // A token that says it is limited, in a way that cannot be read, signs nobody in: neither by itself nor by the cookie beside it.
      const tokenScope = readSessionScope(decoded?.scope)
      if (decoded?.sub && !tokenScope.isReadable) {
        recordTheSessionResolution({ path: 'jwt', result: 'none' })
        return null
      }
      if (decoded?.sub) {
        try {
          const user = await new Servable.App.Query('_User').get(decoded.sub, { useMasterKey: true })
          if (user) {
            // Transient, request-scoped only - never persisted (no .set()/.save() involved).
            // Lets a requireStepUp route locate the exact _Session this request authenticated
            // with (via processHttp's checkStepUpFreshness call) without a second full lookup -
            // the JWT payload already carries the session id (sid), no query needed here.
            user._authSessionId = decoded.sid
            // What a limited session may do, for the engine's gate (lib/auth/sessionScope.js). Null for a full session.
            user._authSessionScope = tokenScope.scope
            recordTheSessionResolution({ path: 'jwt', result: 'user' })
            return user
          }
        } catch (e) {
          // Fall through to legacy resolution below (e.g. user deleted since token was issued).
        }
      }
    }
  }

  const sessiontoken = getSessionToken(request)
  if (!sessiontoken) {
    recordTheSessionResolution({ path: 'no_token', result: 'none' })
    return null
  }

  try {
    const session = await resolvedSessionOf({ sessionToken: sessiontoken })
    if (!session.user) {
      recordTheSessionResolution({ path: session.source, result: 'none' })
      return null
    }

    // Same device check refreshSessionTokens.js applies to the refresh token, extended to this
    // path - without it the legacy cookie is the way AROUND device binding: a caller holding it
    // never touches the refresh endpoint, so the binding there never sees them. Fails open when
    // either side is missing, exactly like the refresh path, so partner API callers sending the
    // token as a bare header (see getSessionToken below) and older sessions predating
    // installationId keep working. Checked on every request, cached session or not: the cache
    // remembers the session, never this request's device.
    if (authConfig.legacySessionDeviceBindingEnabled) {
      const boundInstallationId = session.installationId
      const installationId = request.headers?.['x-servable-installation-id']
      if (boundInstallationId && installationId && boundInstallationId !== installationId) {
        console.warn('[Servable Auth] session rejected: device mismatch', JSON.stringify({
          sessionId: session.sessionId,
          boundInstallationId,
          requestInstallationId: installationId,
          createdWith: session.createdWith,
        }))
        recordTheSessionResolution({ path: session.source, result: 'device_mismatch' })
        return null
      }
    }

    const user = session.user
    user._authSessionId = session.sessionId
    user._authSessionScope = session.scope || null
    recordTheSessionResolution({ path: session.source, result: 'user' })
    return user
  } catch (e) {
    console.error(e)
    return null
  }
}

// The session a token opens, with its own copy of the user: from this process's session-user cache when it holds
// it (lib/sessionUserCache: 10 s, forgotten at once on a sign-out or a saved user), else from `_Session`, which is
// then remembered. `user` null when the token opens nothing; that answer is never remembered. `source` says where it came
// from (`cache` or `session_query`), for the counts of production proof 3.5.
/**
 * @param {{ sessionToken: string }} props
 * @returns {Promise<{ user: any, source: 'cache' | 'session_query', sessionId?: string, userId?: string, expiresAtMilliseconds?: number, installationId?: string | null, createdWith?: any, scope?: Record<string, string> | null }>}
 */
const resolvedSessionOf = async ({ sessionToken }) => {
  const cache = await sessionUserCacheOfThisProcess()
  const hash = cache ? hashedSessionTokenOf(sessionToken) : null
  const cached = cache ? cache.read(hash) : null
  if (cached) {
    return { ...cached, user: userFromSnapshot(cached.userSnapshot), source: 'cache' }
  }

  const invalidationCountAtStart = cache ? cache.invalidationCount() : 0
  const query = new Servable.App.Query('_Session')
    .equalTo("sessionToken", sessionToken)
    .greaterThan("expiresAt", (new Date()))
    .include("user")

  const session = await query.first({ useMasterKey: true })
  if (!session) {
    return { user: null, source: 'session_query' }
  }
  const user = session.get('user')
  if (!user) {
    return { user: null, source: 'session_query' }
  }
  const { isReadable: isScopeReadable, scope } = readSessionScope(session.get('scope'))
  if (!isScopeReadable) {
    console.warn('[Servable Auth] session rejected: its scope cannot be read', JSON.stringify({ sessionId: session.id }))
    return { user: null, source: 'session_query' }
  }

  const resolved = {
    sessionId: session.id,
    userId: user.id,
    expiresAtMilliseconds: session.get('expiresAt')?.getTime?.() ?? 0,
    installationId: session.get('installationId') || null,
    createdWith: session.get('createdWith') || null,
    // Remembered with the session: the second request within the cache's window is as limited as the first.
    scope,
  }
  if (cache) {
    const userSnapshot = userSnapshotOf(user)
    if (userSnapshot) {
      cache.remember(hash, { ...resolved, userSnapshot }, { invalidationCountAtStart })
    }
  }
  return { ...resolved, user, source: 'session_query' }
}


import cookie from 'cookie'; // built-in parser lib (lightweight)

function getSessionToken(request) {
  // 1️⃣ First, try custom header (for partner APIs, etc.)
  const headerToken = request.headers['x-servable-session-token'];
  if (headerToken) return headerToken;

  // 2️⃣ Then, try cookie-parser's output
  const parsedCookie = request.cookies?.['x-servable-session-token'];
  if (parsedCookie) return parsedCookie;

  // 3️⃣ Finally, parse raw cookie header if needed
  const raw = request.headers.cookie;
  if (raw) {
    const cookies = cookie.parse(raw);
    return cookies['x-servable-session-token'] || null;
  }

  return null;
}
