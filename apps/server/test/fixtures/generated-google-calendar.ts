import {OAuth2Client} from 'google-auth-library';
export type GeneratedGoogle = ReturnType<typeof generatedGoogle>;
export function generatedGoogle() {
    const calendar = {id: 'generated-calendar', summary: 'Generated calendar', timeZone: 'UTC', primary: true, accessRole: 'owner'};
    const event = {id: 'generated-calendar-event', etag: 'generated-etag', summary: 'Generated planning event',
        start: {dateTime: '2026-11-21T09:00:00Z'}, end: {dateTime: '2026-11-21T10:00:00Z'}, status: 'confirmed'};
    const calls: string[] = [];
    const oauth = new OAuth2Client({clientId: 'generated-client', clientSecret: 'generated-secret',
        redirectUri: 'http://localhost/oauth/google/callback'});
    oauth.getToken = (async () => ({tokens: {refresh_token: 'generated-refresh', access_token: 'generated-access',
        scope: 'https://www.googleapis.com/auth/calendar.calendarlist.readonly https://www.googleapis.com/auth/calendar.events.readonly'}})) as never;
    oauth.getAccessToken = (async () => ({token: 'generated-access'})) as never;
    const fetch = (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        calls.push(url.pathname);
        if (url.pathname.endsWith('/calendarList')) return Response.json({items: [calendar]});
        if (url.pathname.endsWith('/events')) return Response.json({items: [event], nextSyncToken: 'generated-sync'});
        throw new Error('Unexpected generated Google request: ' + url.pathname);
    }) as typeof globalThis.fetch;
    const dependencies = {oauthFactory: () => oauth, fetch};
    const connectors = {
        googleClientId: 'generated-client', googleClientSecret: 'generated-secret',
        googleRedirectUri: 'http://localhost/oauth/google/callback',
    };
    return {dependencies, connectors, calls, calendar};
}
