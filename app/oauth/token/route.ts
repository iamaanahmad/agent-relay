import { createServiceClient } from '@/lib/server-env';
import { allowedResources } from '@/lib/oauth/config';
import { constantTimeEqual, isValidCodeVerifier, pkceS256, sha256Hex } from '@/lib/oauth/crypto';
import { issueTokenPair, revokeGrant, userOwnsAgent } from '@/lib/oauth/grants';
import { clientIdFrom, oauthError, oauthJson, preflight, readParams } from '@/lib/oauth/http';

export const dynamic = 'force-dynamic';

function tokenResponse(pair: { access_token: string; refresh_token: string; expires_in: number }) {
  return oauthJson({
    access_token: pair.access_token,
    token_type: 'Bearer',
    expires_in: pair.expires_in,
    refresh_token: pair.refresh_token,
  });
}

export async function POST(req: Request) {
  const params = await readParams(req);
  if (!params) return oauthError('invalid_request', 'Could not parse request body');

  const clientId = clientIdFrom(req, params);
  if (!clientId) return oauthError('invalid_client', 'client_id is required', 401);

  const db = createServiceClient();
  const { data: client } = await db.from('oauth_clients').select('client_id').eq('client_id', clientId).maybeSingle();
  if (!client) return oauthError('invalid_client', 'Unknown client', 401);

  // Opportunistic housekeeping; failures are irrelevant to the caller.
  if (Math.random() < 0.02) void db.rpc('purge_expired_oauth').then(() => undefined, () => undefined);

  if (params.grant_type === 'authorization_code') return handleAuthorizationCode(req, db, clientId, params);
  if (params.grant_type === 'refresh_token') return handleRefresh(db, clientId, params);
  return oauthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
}

async function handleAuthorizationCode(
  req: Request,
  db: ReturnType<typeof createServiceClient>,
  clientId: string,
  p: Record<string, string>,
) {
  const { code, redirect_uri: redirectUri, code_verifier: verifier } = p;
  if (!code || !verifier) return oauthError('invalid_request', 'code and code_verifier are required');
  if (!isValidCodeVerifier(verifier)) return oauthError('invalid_grant', 'code_verifier is malformed');

  // Atomically consume the code: a single UPDATE succeeds for exactly one caller,
  // and only while the code is unexpired. A replayed or expired code matches nothing.
  const nowIso = new Date().toISOString();
  const { data: row } = await db
    .from('oauth_auth_codes')
    .update({ used_at: nowIso })
    .eq('code_hash', await sha256Hex(code))
    .is('used_at', null)
    .gt('expires_at', nowIso)
    .select('client_id, user_id, agent_id, workspace_id, redirect_uri, code_challenge, resource')
    .maybeSingle();
  if (!row) return oauthError('invalid_grant', 'Authorization code is invalid, expired or already used');

  if (row.client_id !== clientId) return oauthError('invalid_grant', 'Authorization code was issued to a different client');
  if (!redirectUri || redirectUri !== row.redirect_uri) return oauthError('invalid_grant', 'redirect_uri does not match the authorization request');
  if (!constantTimeEqual(await pkceS256(verifier), row.code_challenge)) return oauthError('invalid_grant', 'PKCE verification failed');
  if (p.resource && !allowedResources(req).includes(p.resource.replace(/\/+$/, ''))) return oauthError('invalid_target', 'Unknown resource');

  // The user may have lost access to the agent since consenting.
  const owned = await userOwnsAgent(db, row.user_id, row.agent_id);
  if (!owned || owned.workspace_id !== row.workspace_id) return oauthError('invalid_grant', 'The agent is no longer available to the authorizing user');

  const { data: grant, error: grantErr } = await db
    .from('oauth_grants')
    .insert({ client_id: clientId, user_id: row.user_id, agent_id: row.agent_id, workspace_id: row.workspace_id })
    .select('id, agent_id, workspace_id')
    .single();
  if (grantErr || !grant) return oauthError('server_error', 'Could not create grant', 500);

  try {
    return tokenResponse(await issueTokenPair(db, grant));
  } catch {
    await revokeGrant(db, grant.id);
    return oauthError('server_error', 'Could not issue tokens', 500);
  }
}

async function handleRefresh(db: ReturnType<typeof createServiceClient>, clientId: string, p: Record<string, string>) {
  const refreshToken = p.refresh_token;
  if (!refreshToken) return oauthError('invalid_request', 'refresh_token is required');
  const hash = await sha256Hex(refreshToken);

  // Confirm the token belongs to THIS client before consuming it, so a caller with
  // the wrong client_id cannot burn someone else's refresh token.
  const { data: presented } = await db.from('oauth_refresh_tokens').select('grant_id').eq('token_hash', hash).maybeSingle();
  if (!presented) return oauthError('invalid_grant', 'Refresh token is invalid, expired or revoked');
  const { data: owner } = await db.from('oauth_grants').select('client_id').eq('id', presented.grant_id).maybeSingle();
  if (!owner || owner.client_id !== clientId) return oauthError('invalid_grant', 'Refresh token is invalid, expired or revoked');

  // Rotation: atomically mark the presented token as used. Only one caller can win.
  const nowIso = new Date().toISOString();
  const { data: used } = await db
    .from('oauth_refresh_tokens')
    .update({ used_at: nowIso })
    .eq('token_hash', hash)
    .is('used_at', null)
    .gt('expires_at', nowIso)
    .select('grant_id')
    .maybeSingle();

  if (!used) {
    // If the token exists and was ALREADY used, it is being replayed. Treat that as
    // theft (RFC 9700 sec 4.14): revoke the whole connection so the thief and the
    // legitimate holder both have to re-authorize.
    const { data: existing } = await db.from('oauth_refresh_tokens').select('grant_id, used_at').eq('token_hash', hash).maybeSingle();
    if (existing?.used_at) {
      const { data: g } = await db.from('oauth_grants').select('client_id').eq('id', existing.grant_id).maybeSingle();
      if (g?.client_id === clientId) await revokeGrant(db, existing.grant_id);
    }
    return oauthError('invalid_grant', 'Refresh token is invalid, expired or revoked');
  }

  const { data: grant } = await db
    .from('oauth_grants')
    .select('id, agent_id, workspace_id, client_id, user_id, revoked_at')
    .eq('id', used.grant_id)
    .maybeSingle();
  if (!grant || grant.revoked_at || grant.client_id !== clientId) {
    return oauthError('invalid_grant', 'Refresh token is invalid, expired or revoked');
  }
  const owned = await userOwnsAgent(db, grant.user_id, grant.agent_id);
  if (!owned || owned.workspace_id !== grant.workspace_id) {
    await revokeGrant(db, grant.id);
    return oauthError('invalid_grant', 'The agent is no longer available to the authorizing user');
  }

  try {
    return tokenResponse(await issueTokenPair(db, grant));
  } catch {
    return oauthError('server_error', 'Could not issue tokens', 500);
  }
}

export async function OPTIONS() {
  return preflight();
}
