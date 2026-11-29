import { metadataJson, preflight } from '@/lib/oauth/http';
import { protectedResourceMetadata } from '@/lib/oauth/metadata';

export const dynamic = 'force-dynamic';

// Un-suffixed form: describes the primary MCP endpoint (/mcp).
export async function GET(req: Request) {
  return metadataJson(protectedResourceMetadata(req, 'mcp'));
}

export async function OPTIONS() {
  return preflight();
}
