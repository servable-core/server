export function createLimitedSessionsContract({ engineLimitedSessions }: {
    engineLimitedSessions?: {
        enforcementOfTheEngine?: () => {
            isEnforced: boolean;
            reason?: string;
        };
    } | null;
}): {
    enforcement: () => {
        isEnforced: boolean;
        reason?: string;
    };
    areEnforced: () => boolean;
    enforcementOfTheEngine?: () => {
        isEnforced: boolean;
        reason?: string;
    };
};
export default createLimitedSessionsContract;
