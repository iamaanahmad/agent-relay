import { metadataJson, preflight } from '@/lib/oauth/http';
import { protectedResourceMetadata } from '@/lib/oauth/metadata';

export const dynamic = 'force-dynamic';

// RFC 9728 path-suffixed form: /.well-known/oauth-protected-resource/<resource path>
//   /mcp       -> https://<app>/mcp
//   /upstream  -> the Supabase Edge Function URL (legacy endpoint)
export async function GET(req: Request, { params }: { params: { variant: string } }) {
  if (params.variant === 'mcp' || params.variant === 'upstream') {
    return metadataJson(protectedResourceMetadata(req, params.variant));
  }
  return Response.json({ error: 'not_found' }, { status: 404 });
}

export async function OPTIONS() {
  return preflight();
}
