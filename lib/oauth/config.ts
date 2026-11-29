import { upstreamMcpUrl } from '@/lib/server-env';

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60; // 1 hour
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
export const AUTH_CODE_TTL_SECONDS = 10 * 60; // 10 minutes

// Canonical public origin, e.g. https://agentrelay.cit.org.in
// All discovery documents, metadata URLs and endpoints are built from this.
// In production APP_URL is required. Outside production we fall back to the
// request origin so local development works without extra setup.
export function appUrl(req?: Request): string {
  const configured = process.env.APP_URL?.trim().replace(/\/+$/, '');
  if (configured) return configured;
  if (process.env.NODE_ENV !== 'production' && req) return new URL(req.url).origin;
  throw new Error('APP_URL is not configured');
}

// The MCP resource clients should use (proxies to the Supabase Edge Function).
export function mcpResourceUrl(req?: Request): string {
  return `${appUrl(req)}/mcp`;
}

// URLs that are valid values for the RFC 8707 `resource` parameter.
export function allowedResources(req?: Request): string[] {
  return [mcpResourceUrl(req), upstreamMcpUrl()];
}

export function protectedResourceMetadataUrl(req: Request, variant: 'mcp' | 'upstream' = 'mcp'): string {
  return `${appUrl(req)}/.well-known/oauth-protected-resource/${variant}`;
}
