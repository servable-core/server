import { jest } from '@jest/globals'
import mintSessionTokens from '../../src/domain/servable/user/mintSessionTokens.js'
import refreshSessionTokens from '../../src/domain/servable/user/refreshSessionTokens.js'
import checkStepUpFreshness from '../../src/domain/servable/user/checkStepUpFreshness.js'
import confirmStepUp from '../../src/domain/servable/user/confirmStepUp.js'
import userResolver from '../../src/launch/wireSchema/register/routes/utils/userResolver.js'
import { resetSessionUserCacheOfThisProcessForTests } from '../../src/lib/sessionUserCache/index.js'
import { createAccessToken, hashToken, verifyAccessToken } from '../../src/lib/auth/tokenRotation.js'
import { readSessionScope, secondsWithinTheSession } from '../../src/lib/auth/sessionScope.js'
import { createLimitedSessionsContract } from '../../src/domain/servable/limitedSessions/index.js'

// The limit of a session (`_Session.scope`, cross-domain sign-in, Q940 a) follows it everywhere: into every token minted, rotated, re-delivered
// or rebuilt, and through the session-user cache. It is never widened, and a scope that cannot be read signs nobody in.

const SECRET = 'a-secret-for-this-test-only'
const SCOPE = { kind: 'reader', publicationId: 'pub1' }
const DAY = 24 * 60 * 60 * 1000

class FakeUser {
  constructor (json = {}) {
    this.className = '_User'
    this.id = json.objectId
    this.attributes = { ...json }
  }

  get (key) { return this.attributes[key] }
  toJSON () { return { ...this.attributes } }
  static fromJSON (json) { return new FakeUser({ ...json }) }
}

const user = new FakeUser({ objectId: 'user1', username: 'ada@example.com' })

const servableWith = (row) => {
  const lookups = { count: 0 }
  const objectOf = () => {
    const data = { ...row }
    return {
      id: row.id,
      get: (key) => data[key],
      set: (key, value) => { data[key] = value },
      unset: (key) => { delete data[key] },
      save: async () => { Object.keys(row).forEach((key) => { delete row[key] }); Object.assign(row, data) },
    }
  }
  class Query {
    constructor (className) { this.className = className; this.conditions = {} }
    equalTo (key, value) { this.conditions[key] = value; return this }
    greaterThan () { return this }
    include () { return this }
    async first () {
      lookups.count += 1
      return Object.entries(this.conditions).every(([key, value]) => row[key] === value) ? objectOf() : undefined
    }

    async get (id) { return this.className === '_User' ? user : (row.id === id ? objectOf() : undefined) }
  }
  global.Servable = {
    ServableConfig: { configuration: { config: { server: {} } } },
    App: {
      Query,
      User: { verifyPassword: jest.fn(async () => true) },
      SessionInvalidations: { subscribe: async () => ({ isReported: true, unsubscribe: () => {} }) },
    },
  }
  return { lookups }
}

const limitedRow = (more = {}) => ({
  id: 'session1',
  sessionToken: 'r:limited',
  user,
  scope: { ...SCOPE },
  installationId: 'device1',
  expiresAt: new Date(Date.now() + DAY),
  ...more,
})
const withRefreshToken = (token) => ({ refreshTokenHash: hashToken(token), refreshTokenExpiresAt: new Date(Date.now() + DAY) })
const responseOf = () => ({ cookie: jest.fn(), clearCookie: jest.fn() })
const claimsOf = (accessToken) => verifyAccessToken({ token: accessToken, secret: SECRET })
const cookieSeconds = (response) => response.cookie.mock.calls.at(-1)[2].maxAge / 1000

let infoSpy
let warnSpy
beforeEach(() => {
  process.env.AUTH_JWT_SECRET = SECRET
  resetSessionUserCacheOfThisProcessForTests()
  infoSpy = jest.spyOn(console, 'info').mockImplementation(() => {})
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  infoSpy.mockRestore()
  warnSpy.mockRestore()
  delete process.env.AUTH_JWT_SECRET
})

describe('reading a scope', () => {
  test('none is a full session', () => {
    expect(readSessionScope(undefined)).toEqual({ isLimited: false, isReadable: true, scope: null })
    expect(readSessionScope(null)).toEqual({ isLimited: false, isReadable: true, scope: null })
  })

  test.each([
    ['a text', 'reader'], ['an empty text', ''], ['false', false], ['a list', ['reader']], ['an empty object', {}],
    ['no kind', { publicationId: 'pub1' }], ['a field that is not a text', { kind: 'reader', publicationId: 7 }],
    ['an empty field', { kind: 'reader', publicationId: '' }], ['a nested object', { kind: 'reader', publicationId: { $ne: 1 } }],
  ])('%s cannot be read, and is never a full session', (_case, rawScope) => {
    expect(readSessionScope(rawScope)).toEqual({ isLimited: true, isReadable: false, scope: null })
  })

  test('a limited session ends when its row says so; one with no end has ended', () => {
    const session = { get: () => new Date(10_000) }
    expect(secondsWithinTheSession({ session, isLimited: true, ttlSeconds: 60, now: 0 })).toBe(10)
    expect(secondsWithinTheSession({ session, isLimited: true, ttlSeconds: 5, now: 0 })).toBe(5)
    expect(secondsWithinTheSession({ session, isLimited: false, ttlSeconds: 60, now: 0 })).toBe(60)
    expect(secondsWithinTheSession({ session: { get: () => undefined }, isLimited: true, ttlSeconds: 60 })).toBe(0)
  })
})

describe('every token keeps the limit and ends with the session', () => {
  const ways = {
    'minted': async (row) => {
      const response = responseOf()
      return { response, result: await mintSessionTokens({ user, sessionToken: row.sessionToken, response, rememberMe: true }) }
    },
    'rotated': async (row) => {
      Object.assign(row, withRefreshToken('first'))
      const response = responseOf()
      return { response, result: await refreshSessionTokens({ refreshToken: 'first', response, installationId: 'device1' }) }
    },
    're-delivered after a lost answer': async (row) => {
      Object.assign(row, withRefreshToken('first'))
      await refreshSessionTokens({ refreshToken: 'first', response: responseOf(), installationId: 'device1' })
      const response = responseOf()
      return { response, result: await refreshSessionTokens({ refreshToken: 'first', response, installationId: 'device1' }) }
    },
    'rebuilt from the session': async (row) => {
      const response = responseOf()
      return { response, result: await refreshSessionTokens({ refreshToken: 'unknown', response, installationId: 'device1', sessionToken: row.sessionToken }) }
    },
  }

  test.each(Object.keys(ways))('%s', async (way) => {
    const row = limitedRow({ expiresAt: new Date(Date.now() + 10 * 60 * 1000) })
    servableWith(row)
    const { response, result } = await ways[way](row)
    const claims = claimsOf(result.accessToken)
    expect(claims.scope).toEqual(SCOPE)
    expect(claims.exp * 1000).toBeLessThanOrEqual(row.expiresAt.getTime())
    expect(result.expiresIn).toBeLessThanOrEqual(600)
    expect(result.refreshTokenExpiresIn).toBeLessThanOrEqual(600)
    expect(cookieSeconds(response)).toBeLessThanOrEqual(600)
    expect(row.refreshTokenExpiresAt.getTime()).toBeLessThanOrEqual(row.expiresAt.getTime() + 1000)
    expect(row.scope).toEqual(SCOPE)
  })

  test('a full session is minted and rotated as before: no claim, the whole time', async () => {
    const row = limitedRow({ expiresAt: new Date(Date.now() + 10 * 60 * 1000) })
    delete row.scope
    servableWith(row)
    const minted = await mintSessionTokens({ user, sessionToken: row.sessionToken, response: responseOf() })
    expect(claimsOf(minted.accessToken)).not.toHaveProperty('scope')
    expect(minted.refreshTokenExpiresIn).toBe(2592000)
    Object.assign(row, withRefreshToken('first'))
    const rotated = await refreshSessionTokens({ refreshToken: 'first', response: responseOf(), installationId: 'device1' })
    expect(claimsOf(rotated.accessToken)).not.toHaveProperty('scope')
    expect(rotated.refreshTokenExpiresIn).toBe(2592000)
  })

  test.each([['ended', { expiresAt: new Date(Date.now() - 1000) }], ['unreadable', { scope: 'reader' }]])('an %s limited session mints and refreshes nothing', async (_case, more) => {
    const row = limitedRow(more)
    servableWith(row)
    await expect(mintSessionTokens({ user, sessionToken: row.sessionToken, response: responseOf() })).resolves.toBeNull()
    Object.assign(row, withRefreshToken('first'))
    await expect(refreshSessionTokens({ refreshToken: 'first', response: responseOf(), installationId: 'device1', sessionToken: row.sessionToken }))
      .rejects.toMatchObject({ code: 401 })
  })
})

describe('who a request is', () => {
  const requestWithSession = { headers: { 'x-servable-session-token': 'r:limited' } }
  const requestWithBearer = (scope) => ({
    headers: { authorization: `Bearer ${createAccessToken({ userId: 'user1', sessionId: 'session1', expiresAt: Date.now() + DAY, secret: SECRET, scope })}` },
  })

  test('the session says its limit, the first time and from the cache', async () => {
    const { lookups } = servableWith(limitedRow())
    expect((await userResolver({ request: requestWithSession }))._authSessionScope).toEqual(SCOPE)
    expect((await userResolver({ request: requestWithSession }))._authSessionScope).toEqual(SCOPE)
    expect(lookups.count).toBe(1)
  })

  test('the access token says it too, and a full one says null', async () => {
    servableWith(limitedRow())
    expect((await userResolver({ request: requestWithBearer(SCOPE) }))._authSessionScope).toEqual(SCOPE)
    expect((await userResolver({ request: requestWithBearer(null) }))._authSessionScope).toBeNull()
  })

  test('a scope that cannot be read signs nobody in, whatever cookie comes with it', async () => {
    const full = limitedRow()
    delete full.scope
    servableWith(full)
    const request = requestWithBearer('reader')
    request.headers['x-servable-session-token'] = 'r:limited'
    await expect(userResolver({ request })).resolves.toBeNull()
    resetSessionUserCacheOfThisProcessForTests()
    servableWith(limitedRow({ scope: 'reader' }))
    await expect(userResolver({ request: requestWithSession })).resolves.toBeNull()
  })
})

describe('a limited session is never upgraded', () => {
  test('a password does not confirm it', async () => {
    const row = limitedRow({ stepUpAt: new Date() })
    servableWith(row)
    const limitedUser = Object.assign(new FakeUser({ objectId: 'user1' }), { _authSessionId: 'session1', _authSessionScope: SCOPE })
    await expect(checkStepUpFreshness({ user: limitedUser })).resolves.toBe(false)
    await expect(confirmStepUp({ user: limitedUser, password: 'right' })).rejects.toMatchObject({ code: 403 })
    expect(global.Servable.App.User.verifyPassword).not.toHaveBeenCalled()
  })
})

describe('whether limits are enforced', () => {
  test('only when the engine says so', () => {
    expect(createLimitedSessionsContract({ engineLimitedSessions: undefined }).areEnforced()).toBe(false)
    expect(createLimitedSessionsContract({ engineLimitedSessions: {} }).areEnforced()).toBe(false)
    expect(createLimitedSessionsContract({ engineLimitedSessions: { enforcementOfTheEngine: () => ({ isEnforced: false, reason: 'no' }) } }).enforcement()).toEqual({ isEnforced: false, reason: 'no' })
    expect(createLimitedSessionsContract({ engineLimitedSessions: { enforcementOfTheEngine: () => { throw new Error('broken') } } }).areEnforced()).toBe(false)
    expect(createLimitedSessionsContract({ engineLimitedSessions: { enforcementOfTheEngine: () => ({ isEnforced: true }) } }).areEnforced()).toBe(true)
  })
})
