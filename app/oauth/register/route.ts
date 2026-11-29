import { createServiceClient } from '@/lib/server-env';
import { newClientId } from '@/lib/oauth/crypto';
import { oauthError, oauthJson, preflight } from '@/lib/oauth/http';
import { validateRedirectUri } from '@/lib/oauth/redirect';

export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 8 * 1024;
const MAX_REGISTRATIONS_PER_HOUR = 300; // coarse global brake on unauthenticated writes

// RFC 7591 Dynamic Client Registration. Registers PUBLIC clients only
// (PKCE protects them); no client secret is ever issued.
export async function POST(req: Request) {
  let text: string;
  try {
    text = await req.text();
  } catch {
    return oauthError('invalid_client_metadata', 'Could not read request body');
  }
  if (text.length > MAX_BODY_BYTES) return oauthError('invalid_client_metadata', 'Request body too large', 413);

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    body = parsed as Record<string, unknown>;
  } catch {
    return oauthError('invalid_client_metadata', 'Body must be a JSON object');
  }

  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > 10) {
    return oauthError('invalid_redirect_uri', 'redirect_uris must be an array of 1 to 10 URIs');
  }
  for (const uri of uris) {
    const problem = validateRedirectUri(uri);
    if (problem) return oauthError('invalid_redirect_uri', problem);
  }

  const rawName = typeof body.client_name === 'string' ? body.client_name : '';
  // eslint-disable-next-line no-control-regex
  const clientName = rawName.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100) || 'MCP client';

  const db = createServiceClient();

  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count } = await db.from('oauth_clients').select('client_id', { count: 'exact', head: true }).gte('created_at', since);
  if ((count ?? 0) >= MAX_REGISTRATIONS_PER_HOUR) {
    return oauthError('temporarily_unavailable', 'Too many client registrations. Try again later.', 429, { 'Retry-After': '3600' });
  }

  const clientId = newClientId();
  const redirectUris = Array.from(new Set(uris as string[]));
  const { error } = await db.from('oauth_clients').insert({ client_id: clientId, client_name: clientName, redirect_uris: redirectUris });
  if (error) return oauthError('server_error', 'Could not register client', 500);

  return oauthJson(
    {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    201,
  );
}

export async function OPTIONS() {
  return preflight();
}
