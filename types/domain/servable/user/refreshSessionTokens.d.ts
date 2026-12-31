declare function _default({ refreshToken, request, response, cookieDomain, exposeRefreshToken, installationId, sessionToken, }: {
    refreshToken: any;
    request: any;
    response: any;
    cookieDomain: any;
    exposeRefreshToken?: boolean;
    installationId: any;
    sessionToken: any;
}): Promise<{
    refreshToken: string;
    tokenType: string;
    refreshTokenExpiresIn: number;
    accessToken: string;
    expiresIn: number;
}>;
export default _default;
