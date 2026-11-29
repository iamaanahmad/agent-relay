import { appUrl, mcpResourceUrl } from '@/lib/oauth/config';
import { upstreamMcpUrl } from '@/lib/server-env';

// RFC 8414 authorization server metadata.
export function authorizationServerMetadata(req: Request) {
  const base = appUrl(req);
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
  };
}

// RFC 9728 protected resource metadata. `resource` must equal the URL the
// client actually connects to, so there is one document per MCP URL.
export function protectedResourceMetadata(req: Request, variant: 'mcp' | 'upstream') {
  return {
    resource: variant === 'mcp' ? mcpResourceUrl(req) : upstreamMcpUrl(),
    authorization_servers: [appUrl(req)],
    bearer_methods_supported: ['header'],
    resource_name: 'Agent Relay MCP',
  };
}
