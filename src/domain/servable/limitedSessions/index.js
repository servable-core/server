// Servable.App.LimitedSessions - whether a limited session (`_Session.scope`, lib/auth/sessionScope.js) is really held to its limit in this process.
// An app asks it before opening one, and opens none when the answer is no: with a framework that ignores the scope, such a session would be a full one.
//
// It takes both packages. This one reads the scope and keeps it in every token; the engine hands a closed route no user, and refuses the session at
// Parse's own doors (REST, GraphQL, live queries). An engine that does its part answers `{ isEnforced: true }` from
// `Servable.App.LimitedSessions.enforcementOfTheEngine()`. An older version of either package leaves `areEnforced` undefined or false.

/**
 * @param {{ engineLimitedSessions?: { enforcementOfTheEngine?: () => { isEnforced: boolean, reason?: string } } | null }} props
 */
export const createLimitedSessionsContract = ({ engineLimitedSessions }) => {
  /** @returns {{ isEnforced: boolean, reason?: string }} */
  const enforcement = () => {
    if (typeof engineLimitedSessions?.enforcementOfTheEngine !== 'function') {
      return { isEnforced: false, reason: 'this engine does not hold a session to its scope' }
    }
    try {
      const answer = engineLimitedSessions.enforcementOfTheEngine()
      return answer?.isEnforced === true ? { isEnforced: true } : { isEnforced: false, reason: answer?.reason || 'the engine says no' }
    } catch (error) {
      return { isEnforced: false, reason: error?.message }
    }
  }
  return {
    ...(engineLimitedSessions || {}),
    enforcement,
    areEnforced: () => enforcement().isEnforced,
  }
}

export default createLimitedSessionsContract
