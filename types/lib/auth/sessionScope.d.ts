export function readSessionScope(rawScope: unknown): {
    isLimited: boolean;
    isReadable: boolean;
    scope: Record<string, string> | null;
};
export function scopeOfSession(session: any): {
    isLimited: boolean;
    isReadable: boolean;
    scope: Record<string, string> | null;
};
export function secondsWithinTheSession({ session, isLimited, ttlSeconds, now }: {
    session: any;
    isLimited: boolean;
    ttlSeconds: number;
    now?: number;
}): number;
