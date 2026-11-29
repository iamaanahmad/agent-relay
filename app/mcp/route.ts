import { upstreamMcpUrl } from '@/lib/server-env';
import { protectedResourceMetadataUrl } from '@/lib/oauth/config';
import { corsHeaders, preflight } from '@/lib/oauth/http';

export const dynamic = 'force-dynamic';

// Canonical MCP endpoint: https://<APP_URL>/mcp
//
// A thin pass-through to the Supabase Edge Function (the same implementation that
// serves <supabase>/functions/v1/mcp). Token validation, rate limiting and all tool
// logic stay in the Edge Function, so BOTH credential types work identically here:
//   - manually generated `ar_...` tokens (non-expiring), and
//   - OAuth access tokens (1 hour), which are `ar_...` tokens with expires_at set.
// This route exists so that OAuth discovery (/.well-known/...) lives on the same
// origin as the MCP URL, which many MCP clients require.

const MAX_BODY_BYTES = 256 * 1024;

function challenge(req: Request, hadCredentials: boolean): string {
  const parts = [`Bearer resource_metadata="${protectedResourceMetadataUrl(req, 'mcp')}"`];
  if (hadCredentials) parts.push('error="invalid_token"');
  return parts.join(', ');
}

function hasCredentials(req: Request): boolean {
  return /^Bearer\s+\S+/i.test(req.headers.get('authorization') ?? '');
}

export async function POST(req: Request) {
  const len = Number(req.headers.get('content-length') ?? '0');
  if (len > MAX_BODY_BYTES) return Response.json({ error: 'payload_too_large' }, { status: 413, headers: corsHeaders });

  const headers = new Headers();
  for (const h of ['authorization', 'content-type', 'accept', 'mcp-protocol-version', 'mcp-session-id']) {
    const v = req.headers.get(h);
    if (v) headers.set(h, v);
  }

  let body: ArrayBuffer;
  try {
    body = await req.arrayBuffer();
  } catch {
    return Response.json({ error: 'invalid_request' }, { status: 400, headers: corsHeaders });
  }
  if (body.byteLength > MAX_BODY_BYTES) return Response.json({ error: 'payload_too_large' }, { status: 413, headers: corsHeaders });

  let upstream: Response;
  try {
    upstream = await fetch(upstreamMcpUrl(), {
      method: 'POST',
      headers,
      body,
      cache: 'no-store',
      signal: AbortSignal.timeout(25_000),
    });
  } catch {
    return Response.json({ error: 'upstream_unavailable' }, { status: 502, headers: corsHeaders });
  }

  const out = new Headers(corsHeaders);
  const contentType = upstream.headers.get('content-type');
  if (contentType) out.set('Content-Type', contentType);
  const retryAfter = upstream.headers.get('retry-after');
  if (retryAfter) out.set('Retry-After', retryAfter);
  if (upstream.status === 401) out.set('WWW-Authenticate', challenge(req, hasCredentials(req)));

  return new Response(upstream.status === 204 || upstream.status === 202 ? null : await upstream.arrayBuffer(), {
    status: upstream.status,
    headers: out,
  });
}

// Streamable HTTP clients may open a GET stream; this server is request/response only.
// Without credentials we answer 401 so clients that probe with GET discover OAuth.
export async function GET(req: Request) {
  if (!hasCredentials(req)) {
    return Response.json({ error: 'missing_token' }, {
      status: 401,
      headers: { ...corsHeaders, 'WWW-Authenticate': challenge(req, false) },
    });
  }
  return Response.json({ error: 'method_not_allowed' }, { status: 405, headers: { ...corsHeaders, Allow: 'POST, OPTIONS' } });
}

export async function DELETE() {
  return Response.json({ error: 'method_not_allowed' }, { status: 405, headers: { ...corsHeaders, Allow: 'POST, OPTIONS' } });
}

export async function OPTIONS() {
  return preflight();
}
