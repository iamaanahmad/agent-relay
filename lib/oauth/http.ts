// HTTP helpers shared by the OAuth endpoints.

export const corsHeaders: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, MCP-Protocol-Version, Mcp-Session-Id, Accept',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id',
  'Access-Control-Max-Age': '86400',
};

export function preflight(): Response {
  return new Response(null, { status: 204, headers: corsHeaders });
}

// OAuth responses must never be cached (RFC 6749 section 5.1).
export function oauthJson(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: { ...corsHeaders, 'Cache-Control': 'no-store', Pragma: 'no-cache', ...extra },
  });
}

export function oauthError(error: string, description: string, status = 400, extra: Record<string, string> = {}): Response {
  return oauthJson({ error, error_description: description }, status, extra);
}

// Public discovery documents may be cached briefly.
export function metadataJson(body: unknown): Response {
  return Response.json(body, {
    headers: { ...corsHeaders, 'Cache-Control': 'public, max-age=300' },
  });
}

const MAX_FORM_BYTES = 16 * 1024;

// Token/revocation endpoints take application/x-www-form-urlencoded (RFC 6749);
// JSON is also accepted because some clients send it.
export async function readParams(req: Request): Promise<Record<string, string> | null> {
  let text: string;
  try {
    text = await req.text();
  } catch {
    return null;
  }
  if (text.length > MAX_FORM_BYTES) return null;
  const ct = (req.headers.get('content-type') ?? '').toLowerCase();
  const out: Record<string, string> = {};
  if (ct.includes('application/json')) {
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string') out[k] = v;
      return out;
    } catch {
      return null;
    }
  }
  new URLSearchParams(text).forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

// client_id may arrive in the body or via HTTP Basic (client_secret_basic).
export function clientIdFrom(req: Request, params: Record<string, string>): string | null {
  if (params.client_id) return params.client_id;
  const basic = req.headers.get('authorization')?.match(/^Basic\s+(.+)$/i);
  if (basic) {
    try {
      const decoded = atob(basic[1]);
      const id = decoded.slice(0, decoded.indexOf(':') === -1 ? undefined : decoded.indexOf(':'));
      return decodeURIComponent(id) || null;
    } catch {
      return null;
    }
  }
  return null;
}
