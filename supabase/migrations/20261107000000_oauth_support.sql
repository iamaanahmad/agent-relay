/*
# OAuth 2.1 support for MCP clients (additive)

Existing manually generated `ar_...` agent tokens are NOT changed: the new
`agent_tokens.expires_at` column is NULL for them, which means "never expires".

1. New tables (RLS enabled; only the service role can touch them, except where noted)
- `oauth_clients`        dynamically registered public clients (RFC 7591)
- `oauth_grants`         one row per user-approved client connection (agent + workspace);
                         revoking a grant revokes everything issued under it.
                         Users may SELECT their own grants.
- `oauth_auth_codes`     single-use authorization codes (stored hashed, PKCE S256)
- `oauth_refresh_tokens` rotating refresh tokens (stored hashed, reuse detection)

2. Changes to `agent_tokens`
- `expires_at`      nullable. NULL = non-expiring (all existing/manual tokens).
- `oauth_grant_id`  nullable FK to oauth_grants. Set only for OAuth-issued access tokens.

3. `purge_expired_oauth()` housekeeping function (service role only).
*/

-- 1. Tables ------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.oauth_clients (
  client_id     text PRIMARY KEY,
  client_name   text NOT NULL CHECK (char_length(client_name) BETWEEN 1 AND 100),
  redirect_uris text[] NOT NULL CHECK (cardinality(redirect_uris) BETWEEN 1 AND 10),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.oauth_grants (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id    text NOT NULL REFERENCES public.oauth_clients(client_id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  agent_id     uuid NOT NULL REFERENCES public.agents(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  revoked_at   timestamptz
);

CREATE TABLE IF NOT EXISTS public.oauth_auth_codes (
  code_hash      text PRIMARY KEY,
  client_id      text NOT NULL REFERENCES public.oauth_clients(client_id) ON DELETE CASCADE,
  user_id        uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  agent_id       uuid NOT NULL REFERENCES public.agents(id) ON DELETE CASCADE,
  workspace_id   uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  redirect_uri   text NOT NULL,
  code_challenge text NOT NULL,
  resource       text,
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.oauth_refresh_tokens (
  token_hash text PRIMARY KEY,
  grant_id   uuid NOT NULL REFERENCES public.oauth_grants(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_oauth_grants_user ON public.oauth_grants(user_id);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_agent ON public.oauth_grants(agent_id);
CREATE INDEX IF NOT EXISTS idx_oauth_codes_expires ON public.oauth_auth_codes(expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_grant ON public.oauth_refresh_tokens(grant_id);
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_expires ON public.oauth_refresh_tokens(expires_at);

-- 2. agent_tokens additions (existing rows: NULL / NULL = unchanged behaviour) ----

ALTER TABLE public.agent_tokens
  ADD COLUMN IF NOT EXISTS expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS oauth_grant_id uuid REFERENCES public.oauth_grants(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_tokens_oauth_grant ON public.agent_tokens(oauth_grant_id)
  WHERE oauth_grant_id IS NOT NULL;

-- 3. RLS / privileges ----------------------------------------------------------

ALTER TABLE public.oauth_clients        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_grants         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_auth_codes     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_refresh_tokens ENABLE ROW LEVEL SECURITY;

-- Defense in depth: no Data API access for anon/authenticated except the one
-- SELECT policy below. The service role bypasses RLS.
REVOKE ALL ON public.oauth_clients, public.oauth_auth_codes, public.oauth_refresh_tokens
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.oauth_grants FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.oauth_grants TO authenticated;

DROP POLICY IF EXISTS "select_own_oauth_grants" ON public.oauth_grants;
CREATE POLICY "select_own_oauth_grants" ON public.oauth_grants FOR SELECT
  TO authenticated USING (user_id = auth.uid());

-- 4. Housekeeping ----------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.purge_expired_oauth()
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  DELETE FROM oauth_auth_codes WHERE expires_at < now() - interval '1 day';
  DELETE FROM oauth_refresh_tokens WHERE expires_at < now() - interval '1 day';
  -- Only OAuth-issued access tokens are ever purged; manual tokens
  -- (oauth_grant_id IS NULL) are never touched.
  DELETE FROM agent_tokens
   WHERE oauth_grant_id IS NOT NULL AND expires_at IS NOT NULL
     AND expires_at < now() - interval '1 day';
$$;

REVOKE EXECUTE ON FUNCTION public.purge_expired_oauth() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_expired_oauth() TO service_role;
