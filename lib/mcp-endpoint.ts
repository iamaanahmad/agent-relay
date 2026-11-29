// Canonical MCP endpoint shown to users. Safe to import from client components.
// Override with NEXT_PUBLIC_APP_URL for staging or local development.
// (The legacy <supabase-url>/functions/v1/mcp endpoint keeps working.)
export const APP_ORIGIN = (process.env.NEXT_PUBLIC_APP_URL || 'https://agentrelay.cit.org.in').replace(/\/+$/, '');
export const MCP_ENDPOINT = `${APP_ORIGIN}/mcp`;
