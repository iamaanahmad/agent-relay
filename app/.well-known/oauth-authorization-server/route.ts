import { metadataJson, preflight } from '@/lib/oauth/http';
import { authorizationServerMetadata } from '@/lib/oauth/metadata';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  return metadataJson(authorizationServerMetadata(req));
}

export async function OPTIONS() {
  return preflight();
}
