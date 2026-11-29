import { createServiceClient } from '@/lib/server-env';
import { AUTH_CODE_TTL_SECONDS } from '@/lib/oauth/config';
import { getUserFromBearer, paramsFromSearch, validateAuthorizeRequest } from '@/lib/oauth/authorize';
import { newAuthCode, sha256Hex } from '@/lib/oauth/crypto';
import { userOwnsAgent } from '@/lib/oauth/grants';
import { oauthJson } from '@/lib/oauth/http';
import { appendParams } from '@/lib/oauth/redirect';

export const dynamic = 'force-dynamic';

// Backend for the /oauth/authorize consent page.
// Both methods require the signed-in user's Supabase access token as a Bearer
// header (cookies are intentionally ignored; see getUserFromBearer).

function displayRedirect(uri: string): string {
  try {
    const u = new URL(uri);
    return u.host ? `${u.protocol}//${u.host}` : `${u.protocol}//`;
  } catch {
    return uri;
  }
}

// GET: validate the request and return what the consent page needs to render.
export async function GET(req: Request) {
  const session = await getUserFromBearer(req);
  if (!session) return oauthJson({ error: 'unauthorized' }, 401);

  const params = paramsFromSearch(new URL(req.url).searchParams);
  const result = await validateAuthorizeRequest(createServiceClient(), params, req);

  if (!result.ok) {
    if (result.fatal) return oauthJson({ error: result.error, error_description: result.description, fatal: true }, 400);
    return oauthJson({
      redirect_to: appendParams(result.redirectUri, { error: result.error, error_description: result.description, state: result.state }),
    });
  }

  // Row Level Security limits this to agents in workspaces the user owns.
  const { data: agents } = await session.db
    .from('agents')
    .select('id, name, workspace_id, workspaces(name)')
    .order('name');

  return oauthJson({
    client_name: result.request.client.client_name,
    redirect_display: displayRedirect(result.request.redirectUri),
    user_email: session.user.email ?? null,
    agents: (agents ?? []).map((a: { id: string; name: string; workspaces: { name: string } | { name: string }[] | null }) => ({
      id: a.id,
      name: a.name,
      workspace_name: (Array.isArray(a.workspaces) ? a.workspaces[0]?.name : a.workspaces?.name) ?? null,
    })),
  });
}

// POST: the user approved or denied. Returns where to send the browser next.
export async function POST(req: Request) {
  const session = await getUserFromBearer(req);
  if (!session) return oauthJson({ error: 'unauthorized' }, 401);

  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    body = parsed;
  } catch {
    return oauthJson({ error: 'invalid_request', error_description: 'Body must be a JSON object' }, 400);
  }

  const params: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(body)) if (typeof v === 'string') params[k] = v;

  const db = createServiceClient();
  const result = await validateAuthorizeRequest(db, params, req);
  if (!result.ok) {
    if (result.fatal) return oauthJson({ error: result.error, error_description: result.description, fatal: true }, 400);
    return oauthJson({
      redirect_to: appendParams(result.redirectUri, { error: result.error, error_description: result.description, state: result.state }),
    });
  }
  const { client, redirectUri, codeChallenge, state, resource } = result.request;

  if (body.decision === 'deny') {
    return oauthJson({ redirect_to: appendParams(redirectUri, { error: 'access_denied', error_description: 'The user denied the request', state }) });
  }
  if (body.decision !== 'approve') return oauthJson({ error: 'invalid_request', error_description: 'decision must be "approve" or "deny"' }, 400);

  const agentId = typeof body.agent_id === 'string' ? body.agent_id : '';
  if (!agentId) return oauthJson({ error: 'invalid_request', error_description: 'agent_id is required' }, 400);

  // Ownership is checked twice on purpose: RLS through the user's own session,
  // and explicitly against the service role (what the code will be bound to).
  const { data: visible } = await session.db.from('agents').select('id').eq('id', agentId).maybeSingle();
  const owned = visible ? await userOwnsAgent(db, session.user.id, agentId) : null;
  if (!owned) return oauthJson({ error: 'agent_not_found', error_description: 'Agent not found or not accessible' }, 404);

  const code = newAuthCode();
  const { error } = await db.from('oauth_auth_codes').insert({
    code_hash: await sha256Hex(code),
    client_id: client.client_id,
    user_id: session.user.id,
    agent_id: agentId,
    workspace_id: owned.workspace_id,
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    resource: resource ?? null,
    expires_at: new Date(Date.now() + AUTH_CODE_TTL_SECONDS * 1000).toISOString(),
  });
  if (error) return oauthJson({ error: 'server_error', error_description: 'Could not create authorization code' }, 500);

  return oauthJson({ redirect_to: appendParams(redirectUri, { code, state }) });
}
