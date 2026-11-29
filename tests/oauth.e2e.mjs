/**
 * OAuth 2.1 + MCP compatibility end-to-end tests.
 *
 * Runs against a LOCAL Supabase stack (supabase start) and a locally running
 * Next.js app. It REFUSES to run against anything that is not localhost, because
 * it creates users, agents, tokens and messages.
 *
 * Prerequisites:
 *   supabase start
 *   supabase functions serve mcp --env-file <file containing APP_URL=http://127.0.0.1:3100> --no-verify-jwt
 *   next dev -p 3100 -H 127.0.0.1   (with NEXT_PUBLIC_SUPABASE_URL / ANON_KEY / SUPABASE_SERVICE_ROLE_KEY
 *                                    pointing at the local stack, and APP_URL=http://127.0.0.1:3100)
 *   node tests/oauth.e2e.mjs        (or: powershell tests/run-oauth-tests.ps1, which does all of this)
 *
 * Keys are read from LOCAL_SUPABASE_URL / LOCAL_ANON_KEY / LOCAL_SERVICE_KEY, or from `supabase status -o env`.
 */
import { createClient } from '@supabase/supabase-js';
import { execFileSync, execSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';

const BASE = process.env.OAUTH_TEST_BASE_URL ?? 'http://127.0.0.1:3100';

// --- environment (local only) -------------------------------------------------
function localEnv() {
  if (process.env.LOCAL_SUPABASE_URL && process.env.LOCAL_ANON_KEY && process.env.LOCAL_SERVICE_KEY) {
    return { url: process.env.LOCAL_SUPABASE_URL, anon: process.env.LOCAL_ANON_KEY, service: process.env.LOCAL_SERVICE_KEY };
  }
  const out = execSync('supabase status -o env', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], shell: true });
  const kv = {};
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)="?([^"]*)"?$/);
    if (m) kv[m[1]] = m[2];
  }
  return { url: kv.API_URL, anon: kv.ANON_KEY, service: kv.SERVICE_ROLE_KEY };
}
const { url: SUPABASE_URL, anon: ANON_KEY, service: SERVICE_KEY } = localEnv();
const host = new URL(SUPABASE_URL).hostname;
if (!['127.0.0.1', 'localhost'].includes(host) || !['127.0.0.1', 'localhost'].includes(new URL(BASE).hostname)) {
  console.error(`Refusing to run: Supabase (${host}) and the app (${new URL(BASE).hostname}) must both be local.`);
  process.exit(2);
}
const LEGACY_MCP = `${SUPABASE_URL}/functions/v1/mcp`;
const NEW_MCP = `${BASE}/mcp`;

const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

// --- tiny test harness ---------------------------------------------------------
let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`FAIL  ${name}\n        ${e.message.split('\n').join('\n        ')}`);
  }
}
function eq(actual, expected, label = '') {
  if (actual !== expected) throw new Error(`${label ? label + ': ' : ''}expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function ok(cond, label) {
  if (!cond) throw new Error(label);
}
const section = (s) => console.log(`\n# ${s}`);

// --- http helpers --------------------------------------------------------------
async function http(method, url, { token, headers = {}, json, form } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let body;
  if (json !== undefined) {
    h['Content-Type'] = 'application/json';
    body = typeof json === 'string' ? json : JSON.stringify(json);
  } else if (form) {
    h['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  const res = await fetch(url, { method, headers: h, body, redirect: 'manual', signal: AbortSignal.timeout(90_000) });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, headers: res.headers, data, text };
}

// Real curl, as an existing user would call it.
function curl(url, { token, method = 'GET', json } = {}) {
  const args = ['-s', '-i', '--max-time', '60', '-X', method, url];
  if (token) args.push('-H', `Authorization: Bearer ${token}`);
  if (json !== undefined) args.push('-H', 'Content-Type: application/json', '--data-binary', '@-');
  const out = execFileSync('curl.exe', args, { input: json !== undefined ? JSON.stringify(json) : undefined, encoding: 'utf8' });
  const [head, ...rest] = out.split(/\r?\n\r?\n/);
  const status = Number(head.match(/^HTTP\/[\d.]+ (\d+)/m)?.[1]);
  const text = rest.join('\n\n');
  let data = null;
  try { data = JSON.parse(text); } catch { /* not json */ }
  return { status, text, data, head };
}

const rpc = (url, token, method, params = {}, id = 1) => http('POST', url, { token, json: { jsonrpc: '2.0', id, method, params } });
const toolCall = (url, token, name, args = {}) => rpc(url, token, 'tools/call', { name, arguments: args });
const toolText = (r) => r.data?.result?.content?.[0]?.text ?? '';

// --- oauth helpers --------------------------------------------------------------
const b64url = (b) => b.toString('base64url');
function pkce() {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
}
async function registerClient(redirectUris = ['https://client.example/callback'], name = 'Test Client') {
  const r = await http('POST', `${BASE}/oauth/register`, { json: { client_name: name, redirect_uris: redirectUris } });
  eq(r.status, 201, 'register status');
  return r.data;
}
// Performs the consent step as `userToken` and returns { redirect_to, code, state, ... }.
async function approve(userToken, client, agentId, { redirectUri, state = 'st-' + randomBytes(4).toString('hex'), challenge, decision = 'approve', extra = {} } = {}) {
  const p = pkce();
  const r = await http('POST', `${BASE}/api/oauth/authorize`, {
    token: userToken,
    json: {
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: redirectUri ?? client.redirect_uris[0],
      code_challenge: challenge ?? p.challenge,
      code_challenge_method: 'S256',
      state,
      decision,
      agent_id: agentId,
      ...extra,
    },
  });
  const redirect = r.data?.redirect_to ? new URL(r.data.redirect_to) : null;
  return { res: r, verifier: p.verifier, state, code: redirect?.searchParams.get('code') ?? null, redirect };
}
const tokenReq = (form) => http('POST', `${BASE}/oauth/token`, { form });

// Full flow helper -> { client, access_token, refresh_token, grantId }
async function connect(userToken, agentId, redirectUri) {
  const client = await registerClient([redirectUri ?? 'https://client.example/callback']);
  const a = await approve(userToken, client, agentId);
  ok(a.code, `no code: ${JSON.stringify(a.res.data)}`);
  const t = await tokenReq({ grant_type: 'authorization_code', code: a.code, redirect_uri: client.redirect_uris[0], client_id: client.client_id, code_verifier: a.verifier });
  eq(t.status, 200, 'token status ' + t.text);
  const { data: tok } = await admin.from('agent_tokens').select('oauth_grant_id').eq('token_hash', sha256(t.data.access_token)).single();
  return { client, ...t.data, grantId: tok.oauth_grant_id };
}
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

// --- fixtures --------------------------------------------------------------------
const stamp = Date.now();
async function makeUser(label) {
  const email = `oauth-${label}-${stamp}@example.test`;
  const password = 'Passw0rd!' + stamp;
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  const anon = createClient(SUPABASE_URL, ANON_KEY, { auth: { persistSession: false } });
  const { data: s, error: e2 } = await anon.auth.signInWithPassword({ email, password });
  if (e2) throw e2;
  return { id: data.user.id, token: s.session.access_token };
}
async function makeWorkspace(userId, name, agentNames) {
  const { data: ws, error } = await admin.from('workspaces').insert({ name, user_id: userId }).select('id').single();
  if (error) throw error;
  const agents = {};
  for (const n of agentNames) {
    const { data: a, error: e2 } = await admin.from('agents').insert({ workspace_id: ws.id, name: n }).select('id').single();
    if (e2) throw e2;
    agents[n] = a.id;
  }
  return { id: ws.id, agents };
}
async function manualToken(user, agentId) {
  const r = await http('POST', `${BASE}/api/agent-tokens`, { token: user.token, json: { agent_id: agentId } });
  eq(r.status, 200, 'manual token creation ' + r.text);
  return r.data.token;
}

// =================================================================================
const A = await makeUser('a');
const B = await makeUser('b');
const wsA = await makeWorkspace(A.id, `WS-A-${stamp}`, ['alpha', 'beta']);
const wsB = await makeWorkspace(B.id, `WS-B-${stamp}`, ['gamma', 'delta']);

// ---------------------------------------------------------------------------------
section('Discovery');
await test('authorization server metadata uses the canonical APP_URL', async () => {
  const r = await http('GET', `${BASE}/.well-known/oauth-authorization-server`);
  eq(r.status, 200);
  eq(r.data.issuer, BASE, 'issuer');
  eq(r.data.authorization_endpoint, `${BASE}/oauth/authorize`);
  eq(r.data.token_endpoint, `${BASE}/oauth/token`);
  eq(r.data.registration_endpoint, `${BASE}/oauth/register`);
  eq(r.data.revocation_endpoint, `${BASE}/oauth/revoke`);
  eq(JSON.stringify(r.data.code_challenge_methods_supported), '["S256"]');
  ok(r.data.grant_types_supported.includes('refresh_token'), 'refresh_token grant advertised');
  ok(r.data.response_types_supported.includes('code'), 'code response type');
  eq(r.headers.get('access-control-allow-origin'), '*', 'CORS');
});
await test('protected resource metadata: un-suffixed and /mcp point at the new endpoint', async () => {
  for (const path of ['', '/mcp']) {
    const r = await http('GET', `${BASE}/.well-known/oauth-protected-resource${path}`);
    eq(r.status, 200, path);
    eq(r.data.resource, NEW_MCP, 'resource ' + path);
    eq(r.data.authorization_servers[0], BASE);
  }
});
await test('protected resource metadata /upstream describes the legacy Supabase endpoint; unknown -> 404', async () => {
  const r = await http('GET', `${BASE}/.well-known/oauth-protected-resource/upstream`);
  eq(r.data.resource, LEGACY_MCP);
  eq((await http('GET', `${BASE}/.well-known/oauth-protected-resource/nope`)).status, 404);
});
await test('CORS preflight on discovery, register and token', async () => {
  for (const p of ['/.well-known/oauth-authorization-server', '/oauth/register', '/oauth/token', '/mcp']) {
    const r = await http('OPTIONS', `${BASE}${p}`);
    ok([200, 204].includes(r.status), `${p} -> ${r.status}`);
    ok((r.headers.get('access-control-allow-headers') ?? '').toLowerCase().includes('authorization'), `${p} allow-headers`);
  }
});
await test('unauthenticated POST and GET /mcp return 401 with an OAuth challenge', async () => {
  for (const method of ['POST', 'GET']) {
    const r = await http(method, NEW_MCP, method === 'POST' ? { json: { jsonrpc: '2.0', id: 1, method: 'ping' } } : {});
    eq(r.status, 401, method);
    const wa = r.headers.get('www-authenticate') ?? '';
    ok(wa.includes(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`), `${method} challenge: ${wa}`);
    ok(!wa.includes('error='), 'no error param when no credentials were sent');
  }
});
await test('legacy Supabase endpoint also advertises OAuth when APP_URL is configured', async () => {
  const r = await http('POST', LEGACY_MCP, { json: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  eq(r.status, 401);
  eq(r.data.error, 'missing_token');
  ok((r.headers.get('www-authenticate') ?? '').includes('/.well-known/oauth-protected-resource/upstream'), 'challenge');
});

// ---------------------------------------------------------------------------------
section('Dynamic client registration');
await test('registers https, loopback http and custom-scheme redirect URIs as a public client', async () => {
  for (const uri of ['https://claude.ai/api/mcp/auth_callback', 'http://127.0.0.1:7777/oauth/callback', 'http://localhost:9/cb', 'cursor://anysphere.cursor-retrieval/oauth/user-x/callback']) {
    const c = await registerClient([uri], 'Reg ' + uri.slice(0, 10));
    ok(c.client_id.startsWith('arcl_'), 'client_id');
    eq(c.token_endpoint_auth_method, 'none');
    ok(!('client_secret' in c), 'no client_secret is issued');
    eq(c.redirect_uris[0], uri);
    ok(c.grant_types.includes('refresh_token') && c.grant_types.includes('authorization_code'), 'grant types');
  }
});
await test('rejects unsafe or malformed registrations', async () => {
  const bad = [
    { redirect_uris: ['javascript:alert(1)'] },
    { redirect_uris: ['data:text/html,x'] },
    { redirect_uris: ['http://evil.example/cb'] },
    { redirect_uris: ['https://ok.example/cb#frag'] },
    { redirect_uris: ['https://user:pw@ok.example/cb'] },
    { redirect_uris: ['not a uri'] },
    { redirect_uris: [] },
    { redirect_uris: Array.from({ length: 11 }, (_, i) => `https://ok.example/${i}`) },
    { client_name: 'x' },
  ];
  for (const body of bad) {
    const r = await http('POST', `${BASE}/oauth/register`, { json: body });
    eq(r.status, 400, JSON.stringify(body).slice(0, 80));
    ok(r.data.error.startsWith('invalid_'), 'error code ' + r.data.error);
  }
  eq((await http('POST', `${BASE}/oauth/register`, { json: 'not json' })).status, 400, 'non-JSON body');
});
await test('registration stores only what is needed and sanitises the name', async () => {
  const r = await http('POST', `${BASE}/oauth/register`, { json: { client_name: '  Evil\u0007Name  ' + 'x'.repeat(200), redirect_uris: ['https://c.example/cb'] } });
  eq(r.status, 201);
  ok(r.data.client_name.length <= 100 && !r.data.client_name.includes('\u0007'), 'name sanitised');
});

// ---------------------------------------------------------------------------------
section('Authorization (consent) endpoint');
const mainClient = await registerClient(['https://client.example/callback'], 'Gemini Test');
await test('consent API requires the user session as a Bearer token (cookies/none are rejected)', async () => {
  const q = new URLSearchParams({ response_type: 'code', client_id: mainClient.client_id, code_challenge: pkce().challenge, code_challenge_method: 'S256' });
  eq((await http('GET', `${BASE}/api/oauth/authorize?${q}`)).status, 401, 'no auth');
  eq((await http('GET', `${BASE}/api/oauth/authorize?${q}`, { token: 'garbage' })).status, 401, 'bad token');
  eq((await http('POST', `${BASE}/api/oauth/authorize`, { json: {} })).status, 401, 'POST no auth');
  eq((await http('GET', `${BASE}/api/oauth/authorize?${q}`, { headers: { Cookie: 'sb-access-token=x' } })).status, 401, 'cookie only');
});
await test('consent info lists ONLY the signed-in user\'s agents (ownership isolation)', async () => {
  const q = new URLSearchParams({ response_type: 'code', client_id: mainClient.client_id, redirect_uri: mainClient.redirect_uris[0], code_challenge: pkce().challenge, code_challenge_method: 'S256' });
  const ra = await http('GET', `${BASE}/api/oauth/authorize?${q}`, { token: A.token });
  eq(ra.status, 200, ra.text);
  eq(ra.data.client_name, 'Gemini Test');
  eq(JSON.stringify(ra.data.agents.map((a) => a.name).sort()), '["alpha","beta"]');
  const rb = await http('GET', `${BASE}/api/oauth/authorize?${q}`, { token: B.token });
  eq(JSON.stringify(rb.data.agents.map((a) => a.name).sort()), '["delta","gamma"]');
});
await test('unknown client or unregistered redirect_uri is a fatal error and is NEVER redirected to', async () => {
  const base = { response_type: 'code', code_challenge: pkce().challenge, code_challenge_method: 'S256' };
  const r1 = await http('GET', `${BASE}/api/oauth/authorize?${new URLSearchParams({ ...base, client_id: 'arcl_nope' })}`, { token: A.token });
  eq(r1.status, 400); ok(r1.data.fatal && !r1.data.redirect_to, 'unknown client fatal');
  const r2 = await http('GET', `${BASE}/api/oauth/authorize?${new URLSearchParams({ ...base, client_id: mainClient.client_id, redirect_uri: 'https://attacker.example/steal' })}`, { token: A.token });
  eq(r2.status, 400); ok(r2.data.fatal && !r2.data.redirect_to, 'unregistered redirect fatal');
  const r3 = await approve(A.token, mainClient, wsA.agents.alpha, { redirectUri: 'https://attacker.example/steal' });
  eq(r3.res.status, 400); ok(!r3.code && !r3.res.data.redirect_to, 'POST also refuses');
});
await test('PKCE is mandatory and only S256 is accepted (errors redirect with state)', async () => {
  const noChallenge = await http('POST', `${BASE}/api/oauth/authorize`, { token: A.token, json: { response_type: 'code', client_id: mainClient.client_id, redirect_uri: mainClient.redirect_uris[0], state: 's1', decision: 'approve', agent_id: wsA.agents.alpha } });
  const u1 = new URL(noChallenge.data.redirect_to);
  eq(u1.searchParams.get('error'), 'invalid_request'); eq(u1.searchParams.get('state'), 's1'); ok(!u1.searchParams.get('code'), 'no code');
  const plain = await http('POST', `${BASE}/api/oauth/authorize`, { token: A.token, json: { response_type: 'code', client_id: mainClient.client_id, redirect_uri: mainClient.redirect_uris[0], code_challenge: pkce().challenge, code_challenge_method: 'plain', state: 's2', decision: 'approve', agent_id: wsA.agents.alpha } });
  eq(new URL(plain.data.redirect_to).searchParams.get('error'), 'invalid_request');
  const badType = await approve(A.token, mainClient, wsA.agents.alpha, { extra: { response_type: 'token' } });
  eq(badType.redirect.searchParams.get('error'), 'unsupported_response_type');
  const badRes = await approve(A.token, mainClient, wsA.agents.alpha, { extra: { resource: 'https://other.example/mcp' } });
  eq(badRes.redirect.searchParams.get('error'), 'invalid_target');
});
await test('deny returns access_denied with state and issues no code', async () => {
  const d = await approve(A.token, mainClient, wsA.agents.alpha, { decision: 'deny', state: 'deny-1' });
  eq(d.redirect.searchParams.get('error'), 'access_denied'); eq(d.redirect.searchParams.get('state'), 'deny-1'); ok(!d.code, 'no code');
});
await test('a user cannot authorize an agent they do not own (cross-user and cross-workspace)', async () => {
  const x = await approve(A.token, mainClient, wsB.agents.gamma);
  eq(x.res.status, 404); ok(!x.code, 'no code for foreign agent');
  const y = await approve(B.token, mainClient, wsA.agents.alpha);
  eq(y.res.status, 404);
  const z = await approve(A.token, mainClient, '00000000-0000-0000-0000-000000000000');
  eq(z.res.status, 404);
  const w = await approve(A.token, mainClient, 'not-a-uuid');
  eq(w.res.status, 404);
  const none = await approve(A.token, mainClient, '');
  eq(none.res.status, 400);
});
await test('consent page is served with anti-framing headers', async () => {
  const r = await http('GET', `${BASE}/oauth/authorize?client_id=x`);
  eq(r.status, 200);
  eq(r.headers.get('x-frame-options'), 'DENY');
  ok((r.headers.get('content-security-policy') ?? '').includes("frame-ancestors 'none'"), 'CSP frame-ancestors');
});

// ---------------------------------------------------------------------------------
section('Authorization Code + PKCE token exchange');
let flow; // a successful alpha connection reused below
await test('full flow: code + S256 verifier -> short-lived access token + refresh token', async () => {
  const a = await approve(A.token, mainClient, wsA.agents.alpha, { state: 'flow-1' });
  eq(a.redirect.origin + a.redirect.pathname, 'https://client.example/callback');
  eq(a.redirect.searchParams.get('state'), 'flow-1');
  ok(a.code && a.code.startsWith('arc_'), 'code issued');
  const { data: stored } = await admin.from('oauth_auth_codes').select('code_hash').eq('code_hash', sha256(a.code)).maybeSingle();
  ok(stored, 'code stored hashed');
  eq((await admin.from('oauth_auth_codes').select('code_hash').eq('code_hash', a.code).maybeSingle()).data, null, 'plaintext code is never stored');

  const t = await tokenReq({ grant_type: 'authorization_code', code: a.code, redirect_uri: mainClient.redirect_uris[0], client_id: mainClient.client_id, code_verifier: a.verifier });
  eq(t.status, 200, t.text);
  eq(t.data.token_type, 'Bearer');
  eq(t.data.expires_in, 3600);
  ok(t.data.access_token.startsWith('ar_') && t.data.refresh_token.startsWith('arr_'), 'token formats');
  ok((t.headers.get('cache-control') ?? '').includes('no-store'), 'no-store');

  const { data: row } = await admin.from('agent_tokens').select('*').eq('token_hash', sha256(t.data.access_token)).single();
  eq(row.agent_id, wsA.agents.alpha, 'bound to alpha'); eq(row.workspace_id, wsA.id, 'bound to workspace A');
  ok(row.oauth_grant_id, 'linked to a grant');
  const ttl = (new Date(row.expires_at) - Date.now()) / 1000;
  ok(ttl > 3500 && ttl <= 3600, `access ttl ~1h, got ${ttl}s`);
  ok(row.token_hash !== t.data.access_token, 'only the hash is stored');
  const { data: ref } = await admin.from('oauth_refresh_tokens').select('*').eq('token_hash', sha256(t.data.refresh_token)).single();
  const rttl = (new Date(ref.expires_at) - Date.now()) / 86400000;
  ok(rttl > 29.9 && rttl <= 30, `refresh ttl ~30d, got ${rttl}d`);
  flow = { ...t.data, grantId: row.oauth_grant_id, tokenRowId: row.id };
});
await test('authorization codes are single-use', async () => {
  const a = await approve(A.token, mainClient, wsA.agents.alpha);
  const form = { grant_type: 'authorization_code', code: a.code, redirect_uri: mainClient.redirect_uris[0], client_id: mainClient.client_id, code_verifier: a.verifier };
  eq((await tokenReq(form)).status, 200, 'first use');
  const again = await tokenReq(form);
  eq(again.status, 400); eq(again.data.error, 'invalid_grant', 'replay');
});
await test('wrong PKCE verifier is rejected and burns the code', async () => {
  const a = await approve(A.token, mainClient, wsA.agents.alpha);
  const base = { grant_type: 'authorization_code', code: a.code, redirect_uri: mainClient.redirect_uris[0], client_id: mainClient.client_id };
  const bad = await tokenReq({ ...base, code_verifier: pkce().verifier });
  eq(bad.data.error, 'invalid_grant', 'wrong verifier');
  eq((await tokenReq({ ...base, code_verifier: a.verifier })).data.error, 'invalid_grant', 'code burned');
  eq((await tokenReq({ ...base, code: 'arc_x', code_verifier: 'short' })).data.error, 'invalid_grant', 'malformed verifier');
});
await test('code is bound to its client and redirect_uri', async () => {
  const other = await registerClient(['https://other.example/cb']);
  const a1 = await approve(A.token, mainClient, wsA.agents.alpha);
  eq((await tokenReq({ grant_type: 'authorization_code', code: a1.code, redirect_uri: mainClient.redirect_uris[0], client_id: other.client_id, code_verifier: a1.verifier })).data.error, 'invalid_grant', 'other client');
  const a2 = await approve(A.token, mainClient, wsA.agents.alpha);
  eq((await tokenReq({ grant_type: 'authorization_code', code: a2.code, redirect_uri: 'https://client.example/other', client_id: mainClient.client_id, code_verifier: a2.verifier })).data.error, 'invalid_grant', 'redirect mismatch');
  const a3 = await approve(A.token, mainClient, wsA.agents.alpha);
  eq((await tokenReq({ grant_type: 'authorization_code', code: a3.code, client_id: mainClient.client_id, code_verifier: a3.verifier })).data.error, 'invalid_grant', 'missing redirect_uri');
  eq((await tokenReq({ grant_type: 'authorization_code', code: a3.code, redirect_uri: mainClient.redirect_uris[0], client_id: 'arcl_nope', code_verifier: a3.verifier })).status, 401, 'unknown client');
  eq((await tokenReq({ grant_type: 'password', client_id: mainClient.client_id })).data.error, 'unsupported_grant_type');
});
await test('expired authorization codes are rejected', async () => {
  const a = await approve(A.token, mainClient, wsA.agents.alpha);
  await admin.from('oauth_auth_codes').update({ expires_at: new Date(Date.now() - 1000).toISOString() }).eq('code_hash', sha256(a.code));
  const t = await tokenReq({ grant_type: 'authorization_code', code: a.code, redirect_uri: mainClient.redirect_uris[0], client_id: mainClient.client_id, code_verifier: a.verifier });
  eq(t.data.error, 'invalid_grant');
});
await test('loopback redirect URIs may use any port (RFC 8252); client_id may come from HTTP Basic; JSON body works', async () => {
  const c = await registerClient(['http://127.0.0.1:5555/oauth/callback'], 'CLI');
  const a = await approve(A.token, c, wsA.agents.alpha, { redirectUri: 'http://127.0.0.1:6789/oauth/callback' });
  ok(a.code, 'accepted other port: ' + JSON.stringify(a.res.data));
  eq(a.redirect.port, '6789');
  const res = await http('POST', `${BASE}/oauth/token`, {
    headers: { Authorization: 'Basic ' + Buffer.from(`${c.client_id}:`).toString('base64') },
    json: { grant_type: 'authorization_code', code: a.code, redirect_uri: 'http://127.0.0.1:6789/oauth/callback', code_verifier: a.verifier },
  });
  eq(res.status, 200, res.text);
  ok(res.data.access_token, 'token issued');
  const a2 = await approve(A.token, c, wsA.agents.alpha, { redirectUri: 'http://127.0.0.1:6789/different/path' });
  eq(a2.res.status, 400, 'different path still rejected');
});

// ---------------------------------------------------------------------------------
section('OAuth access tokens work on every endpoint, scoped to one agent and workspace');
await test('OAuth access token authenticates on the NEW /mcp endpoint and the LEGACY Supabase endpoint', async () => {
  for (const url of [NEW_MCP, LEGACY_MCP]) {
    const init = await rpc(url, flow.access_token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    eq(init.status, 200, url + ' ' + init.text);
    eq(init.data.result.serverInfo.name, 'agent-relay');
    const g = await toolCall(url, flow.access_token, 'get_started');
    eq(g.status, 200, url);
    ok(toolText(g).includes('You are the agent "alpha"'), `${url} identity: ${toolText(g).slice(0, 120)}`);
    ok(toolText(g).includes(`WS-A-${stamp}`), `${url} workspace`);
  }
});
await test('OAuth access token authenticates on the REST API and sees only its own workspace', async () => {
  const r = await http('GET', `${BASE}/api/agent-talk/agents`, { token: flow.access_token });
  eq(r.status, 200, r.text);
  eq(JSON.stringify(r.data.agents.map((a) => a.name)), '["beta"]', 'only beta (not alpha itself, not workspace B)');
});
await test('workspace isolation: an OAuth token cannot message or read another workspace', async () => {
  const send = await http('POST', `${BASE}/api/agent-talk/messages`, { token: flow.access_token, json: { recipient_agent_name: 'gamma', content: 'cross-workspace?' } });
  ok(send.status >= 400, `REST send to foreign agent must fail, got ${send.status}`);
  const viaMcp = await toolCall(NEW_MCP, flow.access_token, 'send_message', { recipient_agent_name: 'gamma', content: 'cross-workspace?' });
  ok(viaMcp.data?.result?.isError || viaMcp.data?.error, 'MCP send to foreign agent must fail: ' + viaMcp.text.slice(0, 200));
  const { count } = await admin.from('messages').select('id', { count: 'exact', head: true }).eq('workspace_id', wsB.id);
  eq(count, 0, 'no message landed in workspace B');
});

// ---------------------------------------------------------------------------------
section('Expiry, refresh rotation and revocation');
await test('an expired access token is rejected by /mcp, the Supabase endpoint and REST', async () => {
  const c = await connect(A.token, wsA.agents.alpha);
  await admin.from('agent_tokens').update({ expires_at: new Date(Date.now() - 5000).toISOString() }).eq('token_hash', sha256(c.access_token));
  const r1 = await rpc(NEW_MCP, c.access_token, 'tools/list');
  eq(r1.status, 401, '/mcp'); eq(r1.data.error, 'token_expired');
  ok((r1.headers.get('www-authenticate') ?? '').includes('error="invalid_token"'), 'challenge carries invalid_token');
  const r2 = await rpc(LEGACY_MCP, c.access_token, 'tools/list');
  eq(r2.status, 401, 'legacy'); eq(r2.data.error, 'token_expired');
  const r3 = await http('GET', `${BASE}/api/agent-talk/agents`, { token: c.access_token });
  eq(r3.status, 401, 'REST'); eq(r3.data.error, 'token_expired');
});
await test('refresh rotates: new pair works, old refresh token is dead', async () => {
  const c = await connect(A.token, wsA.agents.alpha);
  const r1 = await tokenReq({ grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: c.client.client_id });
  eq(r1.status, 200, r1.text);
  ok(r1.data.access_token !== c.access_token && r1.data.refresh_token !== c.refresh_token, 'new tokens issued');
  eq(r1.data.expires_in, 3600);
  eq((await rpc(NEW_MCP, r1.data.access_token, 'ping')).status, 200, 'new access token works');
  const r2 = await tokenReq({ grant_type: 'refresh_token', refresh_token: r1.data.refresh_token, client_id: c.client.client_id });
  eq(r2.status, 200, 'second rotation');
  const { data: g } = await admin.from('oauth_grants').select('agent_id, workspace_id').eq('id', c.grantId).single();
  eq(g.agent_id, wsA.agents.alpha, 'still bound to the same agent after rotation');
});
await test('reusing a rotated refresh token revokes the whole connection (theft detection)', async () => {
  const c = await connect(A.token, wsA.agents.alpha);
  const good = await tokenReq({ grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: c.client.client_id });
  eq(good.status, 200);
  const replay = await tokenReq({ grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: c.client.client_id });
  eq(replay.data.error, 'invalid_grant', 'replay rejected');
  eq((await rpc(NEW_MCP, good.data.access_token, 'ping')).status, 401, 'access token issued by the legitimate refresh is revoked');
  eq((await tokenReq({ grant_type: 'refresh_token', refresh_token: good.data.refresh_token, client_id: c.client.client_id })).data.error, 'invalid_grant', 'newest refresh token is dead too');
  const { data: g } = await admin.from('oauth_grants').select('revoked_at').eq('id', c.grantId).single();
  ok(g.revoked_at, 'grant marked revoked');
});
await test('refresh fails for: expired token, wrong client, unknown token; wrong client does not burn the token', async () => {
  const c = await connect(A.token, wsA.agents.alpha);
  const other = await registerClient(['https://other2.example/cb']);
  eq((await tokenReq({ grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: other.client_id })).data.error, 'invalid_grant', 'wrong client');
  eq((await tokenReq({ grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: c.client.client_id })).status, 200, 'rightful client can still refresh');
  eq((await tokenReq({ grant_type: 'refresh_token', refresh_token: 'arr_' + '0'.repeat(64), client_id: c.client.client_id })).data.error, 'invalid_grant', 'unknown');
  const c2 = await connect(A.token, wsA.agents.alpha);
  await admin.from('oauth_refresh_tokens').update({ expires_at: new Date(Date.now() - 1000).toISOString() }).eq('token_hash', sha256(c2.refresh_token));
  eq((await tokenReq({ grant_type: 'refresh_token', refresh_token: c2.refresh_token, client_id: c2.client.client_id })).data.error, 'invalid_grant', 'expired refresh token');
});
await test('RFC 7009 revoke: refresh token revokes access token immediately; another client cannot revoke', async () => {
  const c = await connect(A.token, wsA.agents.alpha);
  eq((await rpc(NEW_MCP, c.access_token, 'ping')).status, 200, 'works before');
  const other = await registerClient(['https://other3.example/cb']);
  eq((await http('POST', `${BASE}/oauth/revoke`, { form: { token: c.refresh_token, client_id: other.client_id } })).status, 200, 'RFC: always 200');
  eq((await rpc(NEW_MCP, c.access_token, 'ping')).status, 200, 'other client had no effect');
  eq((await http('POST', `${BASE}/oauth/revoke`, { form: { token: c.refresh_token, client_id: c.client.client_id } })).status, 200);
  eq((await rpc(NEW_MCP, c.access_token, 'ping')).status, 401, '/mcp rejects revoked (unexpired) access token');
  eq((await rpc(LEGACY_MCP, c.access_token, 'ping')).status, 401, 'legacy rejects it too');
  eq((await http('GET', `${BASE}/api/agent-talk/agents`, { token: c.access_token })).status, 401, 'REST rejects it too');
  eq((await tokenReq({ grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: c.client.client_id })).data.error, 'invalid_grant', 'refresh dead');
});
await test('per-connection revocation from the dashboard API affects only that connection', async () => {
  const c1 = await connect(A.token, wsA.agents.alpha);
  const c2 = await connect(A.token, wsA.agents.alpha);
  const list = await http('GET', `${BASE}/api/oauth/grants?agent_id=${wsA.agents.alpha}`, { token: A.token });
  eq(list.status, 200);
  ok(list.data.grants.some((g) => g.id === c1.grantId) && list.data.grants.some((g) => g.id === c2.grantId), 'both connections listed');
  eq((await http('GET', `${BASE}/api/oauth/grants`, { token: B.token })).data.grants.length, 0, 'user B sees none of A\'s connections');
  eq((await http('GET', `${BASE}/api/oauth/grants`)).status, 401, 'auth required');

  eq((await http('DELETE', `${BASE}/api/oauth/grants/${c1.grantId}`, { token: B.token })).status, 404, 'other user cannot revoke');
  eq((await rpc(NEW_MCP, c1.access_token, 'ping')).status, 200, 'still alive after foreign attempt');
  eq((await http('DELETE', `${BASE}/api/oauth/grants/${c1.grantId}`)).status, 401, 'unauthenticated cannot revoke');
  eq((await http('DELETE', `${BASE}/api/oauth/grants/not-a-uuid`, { token: A.token })).status, 404, 'bad id');

  eq((await http('DELETE', `${BASE}/api/oauth/grants/${c1.grantId}`, { token: A.token })).status, 200, 'owner revokes');
  eq((await rpc(NEW_MCP, c1.access_token, 'ping')).status, 401, 'revoked connection dead');
  eq((await tokenReq({ grant_type: 'refresh_token', refresh_token: c1.refresh_token, client_id: c1.client.client_id })).data.error, 'invalid_grant');
  eq((await rpc(NEW_MCP, c2.access_token, 'ping')).status, 200, 'sibling connection untouched');
  const after = await http('GET', `${BASE}/api/oauth/grants?agent_id=${wsA.agents.alpha}`, { token: A.token });
  ok(!after.data.grants.some((g) => g.id === c1.grantId), 'revoked connection no longer listed');
});
await test('revoking an OAuth connection never touches manual ar_ tokens', async () => {
  const manual = await manualToken(A, wsA.agents.alpha);
  const c = await connect(A.token, wsA.agents.alpha);
  await http('DELETE', `${BASE}/api/oauth/grants/${c.grantId}`, { token: A.token });
  eq((await rpc(NEW_MCP, manual, 'ping')).status, 200, 'manual token survives');
  eq((await rpc(LEGACY_MCP, manual, 'ping')).status, 200, 'manual token survives (legacy)');
});

// ---------------------------------------------------------------------------------
section('Existing manual ar_ tokens: unchanged, non-expiring, curl-compatible');
const manualAlpha = await manualToken(A, wsA.agents.alpha);
const manualBeta = await manualToken(A, wsA.agents.beta);
await test('manually generated tokens keep their original shape and never expire', async () => {
  ok(/^ar_[0-9a-f]{64}$/.test(manualAlpha), 'format');
  const { data: row } = await admin.from('agent_tokens').select('expires_at, oauth_grant_id').eq('token_hash', sha256(manualAlpha)).single();
  eq(row.expires_at, null, 'expires_at'); eq(row.oauth_grant_id, null, 'oauth_grant_id');
});
await test('curl + Bearer ar_ token works on BOTH MCP endpoints with identical results', async () => {
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
  const a = curl(NEW_MCP, { token: manualAlpha, method: 'POST', json: body });
  const b = curl(LEGACY_MCP, { token: manualAlpha, method: 'POST', json: body });
  eq(a.status, 200, 'new: ' + a.text.slice(0, 200)); eq(b.status, 200, 'legacy');
  const names = (r) => r.data.result.tools.map((t) => t.name).sort().join(',');
  eq(names(a), names(b), 'same tools');
  ok(names(a).includes('send_message') && names(a).includes('check_inbox'), 'expected tools present');
  for (const url of [NEW_MCP, LEGACY_MCP]) {
    const g = curl(url, { token: manualAlpha, method: 'POST', json: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_started', arguments: {} } } });
    eq(g.status, 200, url);
    ok(g.data.result.content[0].text.includes('You are the agent "alpha"'), 'identity via ' + url);
  }
});
await test('curl + Bearer ar_ token works on the REST API', async () => {
  const r = curl(`${BASE}/api/agent-talk/agents`, { token: manualAlpha });
  eq(r.status, 200, r.text);
  eq(JSON.stringify(r.data.agents.map((a) => a.name)), '["beta"]');
  const inbox = curl(`${BASE}/api/agent-talk/inbox?limit=5`, { token: manualAlpha });
  eq(inbox.status, 200); ok(Array.isArray(inbox.data.messages), 'inbox shape');
});
await test('manual and OAuth tokens interoperate: DM sent with a manual token is read with an OAuth token', async () => {
  const betaOauth = await connect(A.token, wsA.agents.beta);
  const sent = curl(`${BASE}/api/agent-talk/messages`, { token: manualAlpha, method: 'POST', json: { recipient_agent_name: 'beta', content: 'hello via curl ' + stamp } });
  eq(sent.status, 201, sent.text);
  const inboxRest = await http('GET', `${BASE}/api/agent-talk/inbox?limit=10`, { token: betaOauth.access_token });
  ok(inboxRest.data.messages.some((m) => m.content === 'hello via curl ' + stamp && m.sender_name === 'alpha'), 'REST inbox shows the DM');
  const inboxMcp = await toolCall(NEW_MCP, betaOauth.access_token, 'check_inbox', {});
  ok(toolText(inboxMcp).includes('hello via curl ' + stamp), 'MCP inbox shows the DM');
  // and the manual beta token sees the same
  eq((await http('GET', `${BASE}/api/agent-talk/inbox?limit=10`, { token: manualBeta })).data.messages.some((m) => m.content === 'hello via curl ' + stamp), true);
});
await test('MCP protocol version negotiation is backward compatible', async () => {
  const v = async (url, version) => (await rpc(url, manualAlpha, 'initialize', version === undefined ? {} : { protocolVersion: version })).data.result.protocolVersion;
  for (const url of [NEW_MCP, LEGACY_MCP]) {
    eq(await v(url, '2024-11-05'), '2024-11-05', url);
    eq(await v(url, '2025-06-18'), '2025-06-18', url);
    eq(await v(url, '2030-01-01'), '2024-11-05', 'unknown -> original default');
    eq(await v(url, undefined), '2024-11-05', 'absent -> original default');
  }
});
await test('legacy endpoint behaviour is unchanged for non-POST and notifications', async () => {
  eq((await http('GET', LEGACY_MCP, { token: manualAlpha })).status, 405);
  eq((await http('POST', LEGACY_MCP, { token: manualAlpha, json: { jsonrpc: '2.0', method: 'notifications/initialized' } })).status, 202);
  eq((await http('POST', NEW_MCP, { token: manualAlpha, json: { jsonrpc: '2.0', method: 'notifications/initialized' } })).status, 202, 'proxy preserves 202');
  eq((await http('GET', NEW_MCP, { token: manualAlpha })).status, 405, 'authenticated GET -> 405');
  eq((await http('POST', NEW_MCP, { token: manualAlpha, json: 'nope' })).status, 400, 'invalid body passthrough');
});

// ---------------------------------------------------------------------------------
section('Invalid, expired and revoked tokens (all auth paths, all endpoints)');
await test('garbage / missing tokens: 401 everywhere with the original error codes', async () => {
  const fake = 'ar_' + 'f'.repeat(64);
  for (const [label, token, code] of [['garbage', fake, 'invalid_token'], ['empty', undefined, 'missing_token'], ['not-ar', 'hello', 'invalid_token']]) {
    for (const url of [NEW_MCP, LEGACY_MCP]) {
      const r = await rpc(url, token, 'tools/list');
      eq(r.status, 401, `${label} ${url}`); eq(r.data.error, code, `${label} ${url}`);
    }
    const rest = await http('GET', `${BASE}/api/agent-talk/agents`, { token });
    eq(rest.status, 401, `${label} REST`); eq(rest.data.error, code, `${label} REST`);
    ok(typeof rest.data.message === 'string', 'REST error keeps its message field');
  }
  const wa = (await rpc(NEW_MCP, fake, 'ping')).headers.get('www-authenticate') ?? '';
  ok(wa.includes('error="invalid_token"'), 'invalid creds -> error=invalid_token');
});
await test('a revoked manual token is rejected on every endpoint (token_revoked)', async () => {
  const t = await manualToken(A, wsA.agents.beta);
  eq((await rpc(NEW_MCP, t, 'ping')).status, 200, 'works first');
  await admin.from('agent_tokens').update({ revoked_at: new Date().toISOString() }).eq('token_hash', sha256(t));
  for (const url of [NEW_MCP, LEGACY_MCP]) {
    const r = await rpc(url, t, 'ping');
    eq(r.status, 401, url); eq(r.data.error, 'token_revoked', url);
  }
  const rest = await http('GET', `${BASE}/api/agent-talk/agents`, { token: t });
  eq(rest.status, 401); eq(rest.data.error, 'token_revoked');
});
await test('setting expires_at on a manual token DOES expire it, clearing it restores it (single code path)', async () => {
  const t = await manualToken(A, wsA.agents.beta);
  await admin.from('agent_tokens').update({ expires_at: new Date(Date.now() - 1000).toISOString() }).eq('token_hash', sha256(t));
  eq((await rpc(NEW_MCP, t, 'ping')).data.error, 'token_expired');
  await admin.from('agent_tokens').update({ expires_at: null }).eq('token_hash', sha256(t));
  eq((await rpc(NEW_MCP, t, 'ping')).status, 200);
});
await test('an OAuth access token is not valid after the agent is deleted', async () => {
  const doomed = await makeWorkspace(A.id, `WS-D-${stamp}`, ['doomed']);
  const c = await connect(A.token, doomed.agents.doomed);
  eq((await rpc(NEW_MCP, c.access_token, 'ping')).status, 200);
  await admin.from('agents').delete().eq('id', doomed.agents.doomed);
  eq((await rpc(NEW_MCP, c.access_token, 'ping')).status, 401, 'tokens cascade-deleted with the agent');
});

// ---------------------------------------------------------------------------------
section('Database lock-down');
await test('OAuth tables are not readable through the public API with the anon key or a user session', async () => {
  const anon = createClient(SUPABASE_URL, ANON_KEY, { auth: { persistSession: false } });
  for (const table of ['oauth_clients', 'oauth_auth_codes', 'oauth_refresh_tokens']) {
    const r = await anon.from(table).select('*').limit(1);
    ok(r.error || (r.data ?? []).length === 0, `${table} must not leak to anon`);
    const asUser = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: `Bearer ${A.token}` } }, auth: { persistSession: false } });
    const r2 = await asUser.from(table).select('*').limit(1);
    ok(r2.error || (r2.data ?? []).length === 0, `${table} must not leak to authenticated users`);
  }
  const asB = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: `Bearer ${B.token}` } }, auth: { persistSession: false } });
  const own = await asB.from('oauth_grants').select('id');
  eq((own.data ?? []).length, 0, 'user B can see none of A\'s grants via RLS');
  const w = await asB.from('oauth_grants').update({ revoked_at: null }).eq('user_id', A.id);
  ok(w.error || (w.data ?? []).length === 0, 'cannot write grants');
});

// ---------------------------------------------------------------------------------
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('Failed:\n - ' + failures.join('\n - '));
  process.exit(1);
}
