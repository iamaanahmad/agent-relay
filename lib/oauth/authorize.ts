import { createClient, SupabaseClient, User } from '@supabase/supabase-js';
import { allowedResources } from '@/lib/oauth/config';
import { isValidCodeChallenge } from '@/lib/oauth/crypto';
import { redirectUriMatches } from '@/lib/oauth/redirect';

export type OAuthClient = { client_id: string; client_name: string; redirect_uris: string[] };

export type AuthorizeRequest = {
  client: OAuthClient;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  resource?: string;
};

// `fatal` errors must be shown to the user and NEVER redirected, because the
// redirect target is not trusted yet (RFC 6749 sec 4.1.2.1).
export type AuthorizeResult =
  | { ok: true; request: AuthorizeRequest }
  | { ok: false; fatal: true; error: string; description: string }
  | { ok: false; fatal: false; redirectUri: string; state?: string; error: string; description: string };

export async function validateAuthorizeRequest(
  db: SupabaseClient,
  p: Record<string, string | undefined>,
  req: Request,
): Promise<AuthorizeResult> {
  const fatal = (description: string): AuthorizeResult => ({ ok: false, fatal: true, error: 'invalid_request', description });

  if (!p.client_id) return fatal('client_id is required');
  const { data: client } = await db
    .from('oauth_clients')
    .select('client_id, client_name, redirect_uris')
    .eq('client_id', p.client_id)
    .maybeSingle();
  if (!client) return fatal('Unknown client_id');

  let redirectUri = p.redirect_uri;
  if (!redirectUri) {
    // OAuth 2.1: redirect_uri may only be omitted when exactly one is registered.
    if (client.redirect_uris.length !== 1) return fatal('redirect_uri is required');
    redirectUri = client.redirect_uris[0] as string;
  } else if (!redirectUriMatches(client.redirect_uris, redirectUri)) {
    return fatal('redirect_uri does not match any URI registered for this client');
  }

  const resolvedRedirect: string = redirectUri;
  const fail = (error: string, description: string): AuthorizeResult => ({
    ok: false, fatal: false, redirectUri: resolvedRedirect, state: p.state, error, description,
  });

  if (p.response_type !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported');
  const codeChallenge = p.code_challenge;
  if (!codeChallenge) return fail('invalid_request', 'code_challenge is required (PKCE)');
  if (p.code_challenge_method !== 'S256') return fail('invalid_request', 'code_challenge_method must be S256');
  if (!isValidCodeChallenge(codeChallenge)) return fail('invalid_request', 'code_challenge is not a valid S256 challenge');
  if (p.state !== undefined && p.state.length > 2000) return fail('invalid_request', 'state is too long');

  if (p.resource) {
    const normalized = p.resource.replace(/\/+$/, '');
    if (!allowedResources(req).includes(normalized)) return fail('invalid_target', 'Unknown resource');
  }

  return {
    ok: true,
    request: { client, redirectUri: resolvedRedirect, codeChallenge, state: p.state, resource: p.resource },
  };
}

// The consent endpoints authenticate with the user's Supabase session passed as
// an explicit Bearer token. Cookies are deliberately NOT used, so a cross-site
// form post cannot ride on the user's session (CSRF).
export async function getUserFromBearer(req: Request): Promise<{ user: User; db: SupabaseClient } | null> {
  const authHeader = req.headers.get('authorization');
  if (!authHeader || !/^Bearer\s+\S+/i.test(authHeader)) return null;
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });
  const { data } = await db.auth.getUser();
  return data?.user ? { user: data.user, db } : null;
}

export function paramsFromSearch(search: URLSearchParams): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const k of ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'resource', 'scope']) {
    const v = search.get(k);
    if (v !== null) out[k] = v;
  }
  return out;
}
