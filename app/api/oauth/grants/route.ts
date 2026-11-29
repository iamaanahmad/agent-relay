import { createServiceClient } from '@/lib/server-env';
import { getUserFromBearer } from '@/lib/oauth/authorize';
import { oauthJson } from '@/lib/oauth/http';

export const dynamic = 'force-dynamic';

// Lists the signed-in user's OAuth client connections ("connected apps").
// Optional ?agent_id= filters to one agent. RLS restricts rows to the caller.
export async function GET(req: Request) {
  const session = await getUserFromBearer(req);
  if (!session) return oauthJson({ error: 'unauthorized' }, 401);

  const agentId = new URL(req.url).searchParams.get('agent_id');
  let q = session.db
    .from('oauth_grants')
    .select('id, client_id, agent_id, workspace_id, created_at, revoked_at')
    .is('revoked_at', null)
    .order('created_at', { ascending: false });
  if (agentId) q = q.eq('agent_id', agentId);
  const { data: grants, error } = await q;
  if (error) return oauthJson({ error: 'lookup_failed' }, 500);

  // Client names live in a service-role-only table.
  const ids = Array.from(new Set((grants ?? []).map((g: { client_id: string }) => g.client_id)));
  const names = new Map<string, string>();
  if (ids.length > 0) {
    const { data: clients } = await createServiceClient().from('oauth_clients').select('client_id, client_name').in('client_id', ids);
    for (const c of clients ?? []) names.set(c.client_id, c.client_name);
  }

  return oauthJson({
    grants: (grants ?? []).map((g: { id: string; client_id: string; agent_id: string; workspace_id: string; created_at: string }) => ({
      id: g.id,
      agent_id: g.agent_id,
      workspace_id: g.workspace_id,
      client_name: names.get(g.client_id) ?? 'Unknown client',
      created_at: g.created_at,
    })),
  });
}
