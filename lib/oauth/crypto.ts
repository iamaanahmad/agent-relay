// Token and PKCE helpers (Web Crypto only, works in the Node and Edge runtimes).

function toHex(buf: ArrayBuffer | Uint8Array): string {
  return Array.from(buf instanceof Uint8Array ? buf : new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function sha256Hex(value: string): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

export function randomHex(bytes = 32): string {
  const raw = new Uint8Array(bytes);
  crypto.getRandomValues(raw);
  return toHex(raw);
}

// Access tokens use the same format as manually generated tokens (`ar_` + 64 hex)
// so every existing validator accepts them unchanged.
export const newAccessToken = () => 'ar_' + randomHex(32);
export const newRefreshToken = () => 'arr_' + randomHex(32);
export const newAuthCode = () => 'arc_' + randomHex(32);
export const newClientId = () => 'arcl_' + randomHex(16);

function base64Url(buf: ArrayBuffer): string {
  let s = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// RFC 7636 S256: BASE64URL(SHA256(code_verifier))
export async function pkceS256(verifier: string): Promise<string> {
  return base64Url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
}

// RFC 7636 section 4.1: 43-128 chars of [A-Za-z0-9-._~]
export const isValidCodeVerifier = (v: string) => /^[A-Za-z0-9\-._~]{43,128}$/.test(v);
// A S256 challenge is a 43-char base64url string.
export const isValidCodeChallenge = (v: string) => /^[A-Za-z0-9\-_]{43}$/.test(v);

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
