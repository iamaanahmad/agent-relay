import { createServiceClient } from '@/lib/server-env';
import { getUserFromBearer } from '@/lib/oauth/authorize';
import { revokeGrant } from '@/lib/oauth/grants';
import { oauthJson } from '@/lib/oauth/http';

export const dynamic = 'force-dynamic';

// Revoke one client connection: its access tokens (immediately, even if unexpired),
// its refresh tokens, and the grant itself. Only the owner can do this.
export async function DELETE(req: Request, { params }: { params: { id: string } }) {
  const session = await getUserFromBearer(req);
  if (!session) return oauthJson({ error: 'unauthorized' }, 401);

  // RLS only exposes the caller's own grants, so another user's id looks like "not found".
  const { data: grant } = await session.db.from('oauth_grants').select('id').eq('id', params.id).maybeSingle();
  if (!grant) return oauthJson({ error: 'not_found' }, 404);

  await revokeGrant(createServiceClient(), grant.id);
  return oauthJson({ revoked: true });
}
