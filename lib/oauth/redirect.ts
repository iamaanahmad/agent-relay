// redirect_uri validation and matching (RFC 6749 sec 3.1.2, RFC 8252 for native apps).

const BLOCKED_SCHEMES = new Set([
  'javascript', 'data', 'file', 'vbscript', 'about', 'blob', 'ftp', 'ws', 'wss', 'view-source', 'chrome', 'chrome-extension',
]);

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

// Returns a human-readable problem, or null when the URI is acceptable.
// Accepted: https URLs, http loopback URLs (CLI tools), and private-use custom
// schemes (desktop apps such as vscode:// or cursor://).
export function validateRedirectUri(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2000) return 'redirect_uri must be a non-empty string up to 2000 characters';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'redirect_uri is not a valid absolute URI';
  }
  if (url.hash) return 'redirect_uri must not contain a fragment';
  if (url.username || url.password) return 'redirect_uri must not contain credentials';
  const scheme = url.protocol.replace(/:$/, '').toLowerCase();
  if (BLOCKED_SCHEMES.has(scheme)) return `redirect_uri scheme "${scheme}" is not allowed`;
  if (scheme === 'https') return null;
  if (scheme === 'http') return isLoopbackHost(url.hostname) ? null : 'http redirect_uri is only allowed for localhost / 127.0.0.1 / [::1]';
  if (!/^[a-z][a-z0-9+.-]*$/.test(scheme)) return 'redirect_uri has an invalid scheme';
  return null;
}

// Exact match, except that loopback http URIs may use any port (RFC 8252 sec 7.3).
export function redirectUriMatches(registered: string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let req: URL;
  try {
    req = new URL(requested);
  } catch {
    return false;
  }
  if (req.protocol !== 'http:' || !isLoopbackHost(req.hostname)) return false;
  return registered.some((r) => {
    try {
      const u = new URL(r);
      return (
        u.protocol === 'http:' &&
        u.hostname === req.hostname &&
        u.pathname === req.pathname &&
        u.search === req.search
      );
    } catch {
      return false;
    }
  });
}

export function appendParams(redirectUri: string, params: Record<string, string | undefined>): string {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.toString();
}
