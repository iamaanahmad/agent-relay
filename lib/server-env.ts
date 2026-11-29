import { createClient, SupabaseClient } from '@supabase/supabase-js';

// Server-only helpers. Never import this file from a client component: it reads
// the service role key, which bypasses RLS.

// `SUPABASE_SERVICE_ROLE_KEY` is the canonical, server-only name.
// The legacy `NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY` is still read as a
// fallback ONLY so existing deployments keep working until their environment
// variable has been renamed. Remove the fallback once that has happened.
export function getServiceRoleKey(): string {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not configured');
  return key;
}

export function createServiceClient(): SupabaseClient {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, getServiceRoleKey(), {
    auth: { persistSession: false },
  });
}

// Upstream Supabase Edge Function that implements the MCP tools.
export function upstreamMcpUrl(): string {
  return `${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/mcp`;
}
