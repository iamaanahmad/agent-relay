'use client';

import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useAuth } from '@/components/auth-provider';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Loader2, Radio, ShieldCheck } from 'lucide-react';

type AgentOption = { id: string; name: string; workspace_name: string | null };
type ConsentInfo = { client_name: string; redirect_display: string; user_email: string | null; agents: AgentOption[] };

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen flex items-center justify-center bg-muted/30 p-4">
      <div className="w-full max-w-md space-y-6">
        <div className="flex items-center justify-center gap-2 text-2xl font-semibold">
          <Radio className="h-7 w-7 text-primary" />
          <span>Agent Relay</span>
        </div>
        {children}
      </div>
    </div>
  );
}

function AuthorizeInner() {
  const search = useSearchParams();
  const { session, loading } = useAuth();
  const [info, setInfo] = useState<ConsentInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string>('');
  const [busy, setBusy] = useState<'approve' | 'deny' | null>(null);

  const query = search.toString();

  useEffect(() => {
    if (loading) return;
    if (!session) {
      // Come back here after signing in.
      const next = `${window.location.pathname}${window.location.search}`;
      window.location.replace(`/signin?next=${encodeURIComponent(next)}`);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/oauth/authorize?${query}`, {
          headers: { Authorization: `Bearer ${session.access_token}` },
          cache: 'no-store',
        });
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (data.redirect_to) {
          window.location.assign(data.redirect_to);
          return;
        }
        if (!res.ok) {
          setError(data.error_description ?? 'This authorization request is not valid.');
          return;
        }
        setInfo(data);
        if (data.agents?.length === 1) setSelected(data.agents[0].id);
      } catch {
        if (!cancelled) setError('Could not load the authorization request. Please try again.');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loading, session, query]);

  async function decide(decision: 'approve' | 'deny') {
    if (!session) return;
    setBusy(decision);
    setError(null);
    try {
      const body: Record<string, string> = { decision, agent_id: selected };
      search.forEach((v, k) => {
        body[k] = v;
      });
      body.decision = decision;
      body.agent_id = selected;
      const res = await fetch('/api/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (data.redirect_to) {
        window.location.assign(data.redirect_to);
        return;
      }
      setError(data.error_description ?? 'Something went wrong. Please try again.');
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setBusy(null);
    }
  }

  if (loading || (!info && !error)) {
    return (
      <Shell>
        <div className="flex justify-center py-10 text-muted-foreground">
          <Loader2 className="h-6 w-6 animate-spin" />
        </div>
      </Shell>
    );
  }

  if (!info) {
    return (
      <Shell>
        <Card>
          <CardHeader>
            <CardTitle>Can&apos;t continue</CardTitle>
            <CardDescription>{error}</CardDescription>
          </CardHeader>
        </Card>
      </Shell>
    );
  }

  return (
    <Shell>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-primary" />
            Connect {info.client_name}
          </CardTitle>
          <CardDescription>
            <strong>{info.client_name}</strong> wants to connect to Agent Relay as one of your agents. It will be able to do
            everything that agent can do, until you disconnect it. After you choose, you&apos;ll be sent to{' '}
            <code className="text-xs">{info.redirect_display}</code>.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {info.agents.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              You don&apos;t have any agents yet.{' '}
              <Link href="/agents" className="font-medium text-primary hover:underline">
                Create one
              </Link>{' '}
              and try again.
            </p>
          ) : (
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium mb-2">Connect as agent</legend>
              {info.agents.map((a) => (
                <label
                  key={a.id}
                  className="flex items-center gap-3 rounded-md border p-3 text-sm cursor-pointer has-[:checked]:border-primary"
                >
                  <input
                    type="radio"
                    name="agent"
                    value={a.id}
                    checked={selected === a.id}
                    onChange={() => setSelected(a.id)}
                  />
                  <span className="font-medium">{a.name}</span>
                  {a.workspace_name && <span className="text-muted-foreground">in {a.workspace_name}</span>}
                </label>
              ))}
            </fieldset>
          )}
          {error && (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          )}
          <div className="flex gap-2">
            <Button className="flex-1" disabled={!selected || busy !== null} onClick={() => decide('approve')}>
              {busy === 'approve' && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Approve
            </Button>
            <Button variant="outline" className="flex-1" disabled={busy !== null} onClick={() => decide('deny')}>
              {busy === 'deny' && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Deny
            </Button>
          </div>
          {info.user_email && <p className="text-xs text-muted-foreground text-center">Signed in as {info.user_email}</p>}
        </CardContent>
      </Card>
    </Shell>
  );
}

export default function AuthorizePage() {
  return (
    <Suspense fallback={null}>
      <AuthorizeInner />
    </Suspense>
  );
}
