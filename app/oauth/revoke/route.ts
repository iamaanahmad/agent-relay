import { createServiceClient } from '@/lib/server-env';
import { sha256Hex } from '@/lib/oauth/crypto';
import { revokeGrant } from '@/lib/oauth/grants';
import { clientIdFrom, oauthJson, preflight, readParams } from '@/lib/oauth/http';

export const dynamic = 'force-dynamic';

// RFC 7009 token revocation. Revoking either an access token or a refresh token
// that belongs to an OAuth connection revokes the whole connection. Manual
// `ar_` tokens (no grant) are not revocable here; use the dashboard for those.
// Per the RFC the response is 200 whether or not the token was recognized.
export async function POST(req: Request) {
  const params = await readParams(req);
  const token = params?.token;
  const clientId = params ? clientIdFrom(req, params) : null;
  if (!token || !clientId) return oauthJson({}, 200);

  const db = createServiceClient();
  const hash = await sha256Hex(token);

  let grantId: string | null = null;
  const { data: refresh } = await db.from('oauth_refresh_tokens').select('grant_id').eq('token_hash', hash).maybeSingle();
  if (refresh) {
    grantId = refresh.grant_id;
  } else {
    const { data: access } = await db.from('agent_tokens').select('oauth_grant_id').eq('token_hash', hash).maybeSingle();
    grantId = access?.oauth_grant_id ?? null;
  }
  if (grantId) {
    const { data: grant } = await db.from('oauth_grants').select('client_id').eq('id', grantId).maybeSingle();
    if (grant?.client_id === clientId) await revokeGrant(db, grantId);
  }
  return oauthJson({}, 200);
}

export async function OPTIONS() {
  return preflight();
}
