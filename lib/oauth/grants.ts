import type { SupabaseClient } from '@supabase/supabase-js';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
} from '@/lib/oauth/config';
import { newAccessToken, newRefreshToken, sha256Hex } from '@/lib/oauth/crypto';

export type Grant = { id: string; agent_id: string; workspace_id: string; client_id: string; user_id: string; revoked_at: string | null };

export type TokenPair = { access_token: string; refresh_token: string; expires_in: number };

// Issue a short-lived access token (a normal agent_tokens row with expires_at set)
// and a rotating refresh token for a grant. Only hashes are persisted.
export async function issueTokenPair(db: SupabaseClient, grant: Pick<Grant, 'id' | 'agent_id' | 'workspace_id'>): Promise<TokenPair> {
  const accessToken = newAccessToken();
  const refreshToken = newRefreshToken();
  const now = Date.now();

  const { data: tokenRow, error: tokErr } = await db
    .from('agent_tokens')
    .insert({
      agent_id: grant.agent_id,
      workspace_id: grant.workspace_id,
      token_hash: await sha256Hex(accessToken),
      token_prefix: accessToken.slice(0, 10),
      expires_at: new Date(now + ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString(),
      oauth_grant_id: grant.id,
    })
    .select('id')
    .single();
  if (tokErr || !tokenRow) throw new Error('could not issue access token');

  const { error: refErr } = await db.from('oauth_refresh_tokens').insert({
    token_hash: await sha256Hex(refreshToken),
    grant_id: grant.id,
    expires_at: new Date(now + REFRESH_TOKEN_TTL_SECONDS * 1000).toISOString(),
  });
  if (refErr) {
    await db.from('agent_tokens').delete().eq('id', tokenRow.id);
    throw new Error('could not issue refresh token');
  }

  return { access_token: accessToken, refresh_token: refreshToken, expires_in: ACCESS_TOKEN_TTL_SECONDS };
}

// Revoke a client connection: the grant, every access token issued under it
// and every outstanding refresh token. Manual `ar_` tokens are never touched
// because they have no oauth_grant_id.
export async function revokeGrant(db: SupabaseClient, grantId: string): Promise<void> {
  const now = new Date().toISOString();
  await db.from('oauth_grants').update({ revoked_at: now }).eq('id', grantId).is('revoked_at', null);
  await db.from('agent_tokens').update({ revoked_at: now }).eq('oauth_grant_id', grantId).is('revoked_at', null);
  await db.from('oauth_refresh_tokens').update({ used_at: now }).eq('grant_id', grantId).is('used_at', null);
}

// The user must still own the workspace the agent belongs to.
export async function userOwnsAgent(db: SupabaseClient, userId: string, agentId: string): Promise<{ workspace_id: string } | null> {
  const { data: agent } = await db.from('agents').select('id, workspace_id').eq('id', agentId).maybeSingle();
  if (!agent) return null;
  const { data: ws } = await db.from('workspaces').select('id').eq('id', agent.workspace_id).eq('user_id', userId).maybeSingle();
  return ws ? { workspace_id: agent.workspace_id } : null;
}
