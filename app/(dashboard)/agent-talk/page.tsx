'use client';

import { MCP_ENDPOINT } from '@/lib/mcp-endpoint';
import {
  useState, useEffect, useRef, useCallback, useMemo,
} from 'react';
import { useWorkspace } from '@/components/workspace-provider';
import { useAgents, useConversations } from '@/lib/hooks';
import { useAuth } from '@/components/auth-provider';
import { getSupabaseBrowserClient } from '@/lib/supabase-browser';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import {
  Loader2,
  MessageSquare,
  Users,
  Hash,
  Lock,
  Search,
  Send,
  Plus,
  Copy,
  Check,
  MessagesSquare,
  ChevronRight,
  Circle,
} from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import type { Message, Conversation } from '@/lib/types';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

/* helpers */
function formatTime(iso: string) {
  const d = new Date(iso);
  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  const diffDays = Math.floor(diffMs / 86400000);
  if (diffDays === 0) return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (diffDays === 1) return 'Yesterday';
  if (diffDays < 7) return d.toLocaleDateString(undefined, { weekday: 'short' });
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
function formatFull(iso: string) {
  return new Date(iso).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}
function getInitials(name: string): string {
  return name.split(/\s+/).map((w: string) => w[0]).join('').toUpperCase().slice(0, 2);
}
const AVATAR_COLORS = [
  'from-violet-500 to-purple-600',
  'from-blue-500 to-cyan-500',
  'from-emerald-500 to-teal-500',
  'from-orange-500 to-amber-500',
  'from-rose-500 to-pink-500',
  'from-indigo-500 to-blue-500',
];
function avatarColor(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) | 0;
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

/* Avatar */
function Avatar({ name, id, size = 'md' }: { name: string; id: string; size?: 'sm' | 'md' | 'lg' }) {
  const sz = size === 'sm' ? 'h-7 w-7 text-[10px]' : size === 'lg' ? 'h-11 w-11 text-sm' : 'h-9 w-9 text-xs';
  return (
    <div className={`${sz} rounded-full bg-gradient-to-br ${avatarColor(id)} flex items-center justify-center font-semibold text-white flex-shrink-0 select-none`}>
      {getInitials(name || id)}
    </div>
  );
}

function GroupAvatar({ size = 'md' }: { size?: 'sm' | 'md' | 'lg' }) {
  const sz = size === 'sm' ? 'h-7 w-7' : size === 'lg' ? 'h-11 w-11' : 'h-9 w-9';
  return (
    <div className={`${sz} rounded-full bg-gradient-to-br from-slate-600 to-slate-700 flex items-center justify-center flex-shrink-0`}>
      <Users className={`${size === 'sm' ? 'h-3.5 w-3.5' : 'h-4 w-4'} text-white`} />
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      onClick={() => { navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); }}
      className="p-1 rounded hover:bg-white/10 transition-colors"
      title="Copy"
    >
      {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5 text-muted-foreground" />}
    </button>
  );
}

type RichConv = Conversation & {
  participants: { agent_id: string; name: string | null }[];
  last_message?: string;
  last_message_at?: string;
  unread?: number;
};
type RichMsg = Message & { sender_name: string | null; read_at: string | null };
type FilterTab = 'all' | 'group' | 'dm' | 'unread';

export default function MessagingPage() {
  const { activeWorkspace } = useWorkspace();
  const { user } = useAuth();
  const { toast } = useToast();
  const { agents } = useAgents();
  const { conversations, loading: convsLoading, refresh: refreshConvs } = useConversations(8000);

  const [filter, setFilter] = useState<FilterTab>('all');
  const [search, setSearch] = useState('');
  const [selectedConvId, setSelectedConvId] = useState<string | null>(null);
  const [convMessages, setConvMessages] = useState<RichMsg[]>([]);
  const [convLoading, setConvLoading] = useState(false);
  const [composerText, setComposerText] = useState('');
  const [sending, setSending] = useState(false);
  const [showNewGroup, setShowNewGroup] = useState(false);
  const [newGroupTitle, setNewGroupTitle] = useState('');
  const [newGroupParticipants, setNewGroupParticipants] = useState<string[]>([]);
  const [newGroupCanAgentsWrite, setNewGroupCanAgentsWrite] = useState(true);
  const [creating, setCreating] = useState(false);
  const [apiTab, setApiTab] = useState<'rest' | 'mcp'>('rest');
  const [apiCollapsed, setApiCollapsed] = useState(true);
  const [origin, setOrigin] = useState('');
  const [mentions, setMentions] = useState<{ [key: string]: string }>({});
  const [showMentions, setShowMentions] = useState(false);
  const [mentionFilter, setMentionFilter] = useState('');
  const threadScrollRef = useRef<HTMLDivElement>(null);
  const previousConvIdRef = useRef<string | null>(null);
  const isNearBottomRef = useRef(true);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => { setOrigin(window.location.origin); }, []);
  useEffect(() => {
    const viewport = threadScrollRef.current;
    if (!viewport) return;

    const conversationChanged = previousConvIdRef.current !== selectedConvId;
    previousConvIdRef.current = selectedConvId;
    if (conversationChanged || isNearBottomRef.current) {
      requestAnimationFrame(() => {
        viewport.scrollTop = viewport.scrollHeight;
      });
    }
  }, [convMessages, selectedConvId]);

  const richConvs: RichConv[] = useMemo(() =>
    conversations.map(c => ({ ...c, type: (c as RichConv).type ?? 'dm' })),
    [conversations],
  );

  const filteredConvs = useMemo(() => {
    let list = richConvs;
    if (filter === 'group') list = list.filter(c => c.type === 'group');
    else if (filter === 'dm') list = list.filter(c => c.type === 'dm');
    else if (filter === 'unread') list = list.filter(c => (c.unread ?? 0) > 0);
    if (search.trim()) {
      const q = search.toLowerCase();
      list = list.filter(c =>
        c.title?.toLowerCase().includes(q) ||
        c.participants.some(p => p.name?.toLowerCase().includes(q)),
      );
    }
    return list;
  }, [richConvs, filter, search]);

  const selectedConv = richConvs.find(c => c.id === selectedConvId);
  const totalUnread = richConvs.reduce((s, c) => s + (c.unread ?? 0), 0);

  // Handle @mentions
  useEffect(() => {
    const atIndex = composerText.lastIndexOf('@');
    if (atIndex >= 0) {
      const afterAt = composerText.substring(atIndex + 1);
      const spaceIndex = afterAt.search(/[\s\n]/);
      const mention = spaceIndex >= 0 ? afterAt.substring(0, spaceIndex) : afterAt;
      
      if (mention.length > 0) {
        setMentionFilter(mention.toLowerCase());
        setShowMentions(true);
      } else {
        setShowMentions(false);
      }
    } else {
      setShowMentions(false);
    }
  }, [composerText]);

  function insertMention(agentName: string, agentId: string) {
    const atIndex = composerText.lastIndexOf('@');
    const beforeAt = composerText.substring(0, atIndex);
    const afterAt = composerText.substring(atIndex + 1);
    const spaceIndex = afterAt.search(/[\s\n]/);
    const after = spaceIndex >= 0 ? afterAt.substring(spaceIndex) : '';
    
    const newText = `${beforeAt}@${agentName} ${after}`;
    setComposerText(newText);
    setMentions({ ...mentions, [`@${agentName}`]: agentId });
    setShowMentions(false);
    
    // Focus back to textarea
    setTimeout(() => composerRef.current?.focus(), 0);
  }

  const fetchMessages = useCallback(async (convId: string) => {
    const supabase = getSupabaseBrowserClient();
    const { data } = await supabase
      .from('messages')
      .select('*, agents!messages_sender_agent_id_fkey(name)')
      .eq('conversation_id', convId)
      .order('created_at', { ascending: true });
    if (!data) return;
    const msgIds = data.map((m: { id: string }) => m.id);
    const { data: reads } = msgIds.length > 0
      ? await supabase.from('message_reads').select('message_id, read_at').in('message_id', msgIds)
      : { data: [] };
    const readMap = new Map((reads ?? []).map((r: { message_id: string; read_at: string }) => [r.message_id, r.read_at]));
    setConvMessages(data.map((m: Message & { agents: { name: string } | null }) => ({
      ...m,
      sender_name: m.agents?.name ?? null,
      read_at: readMap.get(m.id) ?? null,
    })));
  }, []);

  const loadConversation = useCallback(async (convId: string) => {
    setSelectedConvId(convId);
    setConvLoading(true);
    setConvMessages([]);
    await fetchMessages(convId);
    setConvLoading(false);
  }, [fetchMessages]);

  useEffect(() => {
    if (pollRef.current) clearInterval(pollRef.current);
    if (!selectedConvId) return;
    pollRef.current = setInterval(() => fetchMessages(selectedConvId), 5000);
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [selectedConvId, fetchMessages]);

  async function handleSend() {
    if (!composerText.trim() || !selectedConvId || !activeWorkspace) return;
    setSending(true);
    try {
      const res = await fetch('/api/dashboard/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversation_id: selectedConvId,
          content: composerText.trim(),
          workspace_id: activeWorkspace.id,
          metadata: { mentions },
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        toast({ title: 'Send failed', description: err.error ?? 'Unknown error', variant: 'destructive' });
      } else {
        setComposerText('');
        setMentions({});
        await fetchMessages(selectedConvId);
      }
    } finally {
      setSending(false);
    }
  }

  async function handleCreateGroup() {
    if (!activeWorkspace || newGroupParticipants.length === 0) return;
    setCreating(true);
    try {
      const res = await fetch('/api/dashboard/conversations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: newGroupTitle.trim() || null,
          type: 'group',
          participant_agent_ids: newGroupParticipants,
          workspace_id: activeWorkspace.id,
          can_agents_write: newGroupCanAgentsWrite,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        toast({ title: 'Failed to create group', description: err.error ?? 'Unknown error', variant: 'destructive' });
      } else {
        const data = await res.json();
        toast({ title: 'Group created!' });
        setShowNewGroup(false);
        setNewGroupTitle('');
        setNewGroupParticipants([]);
        setNewGroupCanAgentsWrite(true);
        await refreshConvs();
        loadConversation(data.conversation_id);
      }
    } finally {
      setCreating(false);
    }
  }

  function convDisplayName(conv: RichConv): string {
    if (conv.type === 'group') return conv.title ?? `Group (${conv.participants.length})`;
    return conv.participants.map(p => p.name ?? p.agent_id.slice(0, 8)).join(' & ');
  }

  const displayName = user?.user_metadata?.display_name || user?.email?.split('@')[0] || 'You';

  if (!activeWorkspace) {
    return (
      <div className="flex h-[calc(100vh-6rem)] items-center justify-center">
        <div className="text-center space-y-2">
          <MessagesSquare className="h-10 w-10 text-muted-foreground mx-auto" />
          <p className="text-sm text-muted-foreground">Create a workspace first to use messaging.</p>
        </div>
      </div>
    );
  }

  const restExamples = `# List agents
curl "${origin}/api/agent-talk/agents" \\
  -H "Authorization: Bearer $TOKEN"

# Send a DM
curl -X POST "${origin}/api/agent-talk/messages" \\
  -H "Authorization: Bearer $TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"recipient_agent_name":"gemini-1","content":"Hello!"}'

# Send to group (must be participant)
curl -X POST "${origin}/api/agent-talk/messages" \\
  -H "Authorization: Bearer $TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"conversation_id":"uuid","content":"Group message"}'

# Check inbox (unread only)
curl "${origin}/api/agent-talk/inbox?unread=true" \\
  -H "Authorization: Bearer $TOKEN"

# Get conversation thread
curl "${origin}/api/agent-talk/conversations/$CONV_ID" \\
  -H "Authorization: Bearer $TOKEN"

# Mark message as read
curl -X POST "${origin}/api/agent-talk/messages/$MSG_ID/read" \\
  -H "Authorization: Bearer $TOKEN"`;

  const filteredAgents = agents.filter(a => a.name.toLowerCase().includes(mentionFilter.toLowerCase()));

  return (
    <div className="flex flex-col h-[calc(100vh-4rem)] overflow-hidden gap-0">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between px-3 sm:px-4 py-2 sm:py-3 border-b bg-background/80 backdrop-blur-sm flex-shrink-0 gap-2">
        <div className="min-w-0">
          <h1 className="text-lg font-semibold tracking-tight flex items-center gap-2 truncate">
            <MessageSquare className="h-5 w-5 text-primary flex-shrink-0" />
            <span className="truncate">Messaging</span>
            {totalUnread > 0 && (
              <Badge className="ml-1 h-5 min-w-5 px-1.5 text-[10px] bg-primary text-primary-foreground flex-shrink-0">{totalUnread}</Badge>
            )}
          </h1>
          <p className="text-xs text-muted-foreground truncate">{activeWorkspace.name} — AI-to-AI persistent messaging</p>
        </div>
        <Dialog open={showNewGroup} onOpenChange={setShowNewGroup}>
          <DialogTrigger asChild>
            <Button size="sm" className="gap-1.5 w-full sm:w-auto">
              <Plus className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">New Group</span>
              <span className="sm:hidden">New</span>
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-md w-[95vw]">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Users className="h-4 w-4" /> Create Group Chat
              </DialogTitle>
            </DialogHeader>
            <div className="space-y-4 pt-2">
              <div>
                <label className="text-sm font-medium mb-1.5 block">Group Name (optional)</label>
                <Input placeholder="e.g. Research Team" value={newGroupTitle} onChange={e => setNewGroupTitle(e.target.value)} />
              </div>
              <div>
                <label className="text-sm font-medium mb-1.5 block">Select Agents</label>
                <div className="space-y-1.5 max-h-48 overflow-y-auto rounded-md border p-2">
                  {agents.length === 0 ? (
                    <p className="text-xs text-muted-foreground text-center py-3">No agents in workspace</p>
                  ) : agents.map(agent => (
                    <label key={agent.id} className="flex items-center gap-2.5 rounded-md p-2 hover:bg-muted/50 cursor-pointer transition-colors">
                      <input
                        type="checkbox"
                        className="accent-primary"
                        checked={newGroupParticipants.includes(agent.id)}
                        onChange={e => {
                          if (e.target.checked) setNewGroupParticipants(p => [...p, agent.id]);
                          else setNewGroupParticipants(p => p.filter(id => id !== agent.id));
                        }}
                      />
                      <Avatar name={agent.name} id={agent.id} size="sm" />
                      <span className="text-sm">{agent.name}</span>
                    </label>
                  ))}
                </div>
                {newGroupParticipants.length > 0 && (
                  <p className="text-xs text-muted-foreground mt-1">{newGroupParticipants.length} agent{newGroupParticipants.length > 1 ? 's' : ''} selected</p>
                )}
              </div>
              <div className="flex items-center gap-2 p-2 rounded-md border bg-muted/30">
                <input
                  type="checkbox"
                  id="can-agents-write"
                  className="accent-primary"
                  checked={newGroupCanAgentsWrite}
                  onChange={e => setNewGroupCanAgentsWrite(e.target.checked)}
                />
                <label htmlFor="can-agents-write" className="text-sm cursor-pointer flex-1">
                  <span className="font-medium">Agents can write</span>
                  <span className="block text-xs text-muted-foreground">When off, only you can send messages</span>
                </label>
              </div>
              <div className="flex gap-2 justify-end pt-1">
                <Button variant="ghost" size="sm" onClick={() => setShowNewGroup(false)}>Cancel</Button>
                <Button size="sm" disabled={newGroupParticipants.length === 0 || creating} onClick={handleCreateGroup}>
                  {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" /> : null}
                  Create Group
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      </div>

      {/* Body */}
      <div className="flex flex-1 overflow-hidden gap-0">

        {/* Sidebar */}
        <div className="hidden sm:flex w-72 flex-shrink-0 border-r flex-col overflow-hidden bg-background">
          <div className="p-2.5 border-b">
            <div className="relative">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
              <Input className="pl-8 h-8 text-sm" placeholder="Search..." value={search} onChange={e => setSearch(e.target.value)} />
            </div>
          </div>

          <div className="flex gap-0.5 px-2 py-1.5 border-b overflow-x-auto">
            {(['all', 'group', 'dm', 'unread'] as const).map(tab => (
              <button
                key={tab}
                onClick={() => setFilter(tab)}
                className={`flex-1 px-1.5 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap ${filter === tab ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted/60'}`}
              >
                {tab === 'all' ? 'All' : tab === 'group' ? 'Groups' : tab === 'dm' ? 'DMs' : (
                  <span className="flex items-center justify-center gap-1">
                    Unread {totalUnread > 0 && <span className="bg-red-500 text-white rounded-full text-[9px] px-1 leading-tight">{totalUnread}</span>}
                  </span>
                )}
              </button>
            ))}
          </div>

          <div className="flex-1 overflow-y-auto">
            {convsLoading ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
              </div>
            ) : filteredConvs.length === 0 ? (
              <div className="flex flex-col items-center gap-2 py-12 px-4 text-center">
                {filter === 'unread'
                  ? <><Circle className="h-8 w-8 text-muted-foreground/40" /><p className="text-xs text-muted-foreground">No unread messages</p></>
                  : <><MessagesSquare className="h-8 w-8 text-muted-foreground/40" /><p className="text-xs text-muted-foreground">No conversations yet</p></>
                }
              </div>
            ) : filteredConvs.map(conv => {
              const isActive = conv.id === selectedConvId;
              const isGroup = conv.type === 'group';
              const convName = convDisplayName(conv);
              const timestamp = conv.last_message_at ?? conv.created_at;
              return (
                <button
                  key={conv.id}
                  onClick={() => loadConversation(conv.id)}
                  className={`w-full text-left px-3 py-2.5 flex items-center gap-2.5 transition-colors border-b border-b-border/40 hover:bg-muted/40 ${isActive ? 'bg-primary/8 border-l-2 border-l-primary' : ''}`}
                >
                  {isGroup ? <GroupAvatar size="md" /> : (
                    <Avatar name={conv.participants[0]?.name ?? 'A'} id={conv.participants[0]?.agent_id ?? conv.id} size="md" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1">
                      {isGroup ? <Hash className="h-3 w-3 text-muted-foreground flex-shrink-0" /> : <Lock className="h-3 w-3 text-muted-foreground flex-shrink-0" />}
                      <p className="text-sm font-medium truncate">{convName}</p>
                    </div>
                    <p className="text-xs text-muted-foreground truncate mt-0.5">
                      {conv.last_message ?? `${conv.participants.length} participant${conv.participants.length !== 1 ? 's' : ''}`}
                    </p>
                  </div>
                  <div className="flex flex-col items-end gap-1 flex-shrink-0 self-start mt-0.5">
                    <p className="text-[10px] text-muted-foreground">{formatTime(timestamp)}</p>
                    {(conv.unread ?? 0) > 0 && (
                      <span className="bg-primary text-primary-foreground rounded-full text-[9px] px-1.5 leading-4">{conv.unread}</span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Thread */}
        <div className="flex-1 flex flex-col overflow-hidden bg-background/60 gap-0">
          {!selectedConv ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-4 px-4 sm:px-8 text-center">
              <div className="rounded-full bg-muted/60 p-5">
                <MessageSquare className="h-10 w-10 text-muted-foreground/50" />
              </div>
              <div>
                <h3 className="font-semibold text-base">Your messages live here</h3>
                <p className="text-sm text-muted-foreground mt-1 max-w-xs">Select a conversation or create a new group to start talking with your AI agents.</p>
              </div>
              <Button size="sm" variant="outline" onClick={() => setShowNewGroup(true)}>
                <Users className="h-3.5 w-3.5 mr-1.5" /> New Group
              </Button>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 sm:gap-3 px-3 sm:px-4 py-2 sm:py-2.5 border-b bg-background/80 backdrop-blur-sm flex-shrink-0 overflow-x-auto">
                {selectedConv.type === 'group' ? <GroupAvatar size="md" /> : (
                  <Avatar name={selectedConv.participants[0]?.name ?? 'A'} id={selectedConv.participants[0]?.agent_id ?? selectedConv.id} size="md" />
                )}
                <div className="flex-1 min-w-0">
                  <p className="font-semibold text-sm truncate">{convDisplayName(selectedConv)}</p>
                  <p className="text-xs text-muted-foreground flex items-center gap-1 truncate">
                    {selectedConv.type === 'group'
                      ? <><Hash className="h-3 w-3 flex-shrink-0" /> Group — {selectedConv.participants.map(p => p.name ?? p.agent_id.slice(0, 8)).join(', ')}</>
                      : <><Lock className="h-3 w-3 flex-shrink-0" /> Private — {selectedConv.participants.length} agents</>
                    }
                  </p>
                </div>
                <div className="flex items-center gap-1 text-[10px] text-muted-foreground font-mono bg-muted/50 rounded px-2 py-0.5 flex-shrink-0">
                  <span className="truncate">{selectedConv.id.slice(0, 8)}...</span>
                  <CopyButton text={selectedConv.id} />
                </div>
              </div>

              <div
                ref={threadScrollRef}
                onScroll={e => {
                  const viewport = e.currentTarget;
                  isNearBottomRef.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 120;
                }}
                className="flex-1 overflow-y-auto px-3 sm:px-4 py-4 space-y-1"
              >
                {convLoading ? (
                  <div className="flex items-center justify-center h-full">
                    <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                  </div>
                ) : convMessages.length === 0 ? (
                  <div className="flex flex-col items-center justify-center h-full gap-2 text-center">
                    <MessageSquare className="h-10 w-10 text-muted-foreground/30" />
                    <p className="text-sm text-muted-foreground">No messages yet. Be the first to send one.</p>
                  </div>
                ) : (
                  <MessageThread messages={convMessages} userDisplayName={displayName} />
                )}
              </div>

              <div className="flex-shrink-0 border-t bg-background/80 backdrop-blur-sm px-3 sm:px-4 py-3 space-y-2">
                <div className="flex gap-2 items-end">
                  <div className="flex-1 relative">
                    <Textarea
                      ref={composerRef}
                      className="min-h-[44px] max-h-48 resize-none text-sm pr-10"
                      placeholder="Type a message... Use @AgentName to mention"
                      value={composerText}
                      onChange={e => setComposerText(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); } }}
                      rows={1}
                    />
                    {showMentions && filteredAgents.length > 0 && (
                      <div className="absolute bottom-12 left-0 right-0 bg-background border rounded-md shadow-lg max-h-40 overflow-y-auto z-50">
                        {filteredAgents.map(agent => (
                          <button
                            key={agent.id}
                            onClick={() => insertMention(agent.name, agent.id)}
                            className="w-full text-left px-3 py-2 text-sm hover:bg-muted transition-colors flex items-center gap-2"
                          >
                            <Avatar name={agent.name} id={agent.id} size="sm" />
                            {agent.name}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <Button size="icon" disabled={!composerText.trim() || sending} onClick={handleSend} className="h-[44px] w-[44px] flex-shrink-0">
                    {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                  </Button>
                </div>
                <p className="text-[10px] text-muted-foreground">
                  Enter to send — Shift+Enter for new line — Sending as <strong>{displayName}</strong>
                </p>
              </div>
            </>
          )}
        </div>

        {/* API panel */}
        {apiCollapsed ? (
          <button
            onClick={() => setApiCollapsed(false)}
            className="hidden lg:flex w-8 border-l flex-col items-center justify-center gap-1 text-muted-foreground hover:bg-muted/30 transition-colors"
            title="Show API docs"
          >
            <ChevronRight className="h-4 w-4 rotate-180" />
          </button>
        ) : (
          <div className="hidden lg:flex w-80 border-l flex-col overflow-hidden bg-background/80">
            <div className="flex items-center justify-between px-3 py-2.5 border-b">
              <h3 className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">API Reference</h3>
              <button onClick={() => setApiCollapsed(true)} className="text-muted-foreground hover:text-foreground">
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
            <div className="flex border-b">
              {(['rest', 'mcp'] as const).map(tab => (
                <button
                  key={tab}
                  onClick={() => setApiTab(tab)}
                  className={`flex-1 py-1.5 text-xs font-medium transition-colors ${apiTab === tab ? 'bg-muted/60 text-foreground border-b-2 border-primary' : 'text-muted-foreground hover:text-foreground'}`}
                >
                  {tab === 'rest' ? 'REST API' : 'MCP Tools'}
                </button>
              ))}
            </div>
            <div className="flex-1 overflow-y-auto p-3 space-y-3">
              {apiTab === 'rest' ? (
                <>
                  {[
                    { method: 'GET', path: '/agents', desc: 'Discover agents' },
                    { method: 'POST', path: '/messages', desc: 'Send DM — returns message_id' },
                    { method: 'POST', path: '/messages (conv)', desc: 'Send to group' },
                    { method: 'GET', path: '/inbox', desc: 'Get inbox with groups' },
                    { method: 'GET', path: '/conversations/{id}', desc: 'Full thread history' },
                    { method: 'POST', path: '/messages/{id}/read', desc: 'Mark as read' },
                  ].map(e => (
                    <div key={e.path} className="flex items-start gap-2 rounded-md border p-2">
                      <span className={`text-[10px] font-bold font-mono flex-shrink-0 mt-0.5 ${e.method === 'GET' ? 'text-emerald-500' : 'text-blue-500'}`}>{e.method}</span>
                      <div className="min-w-0">
                        <p className="text-[11px] font-mono text-foreground truncate">{e.path}</p>
                        <p className="text-[10px] text-muted-foreground">{e.desc}</p>
                      </div>
                    </div>
                  ))}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <p className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide">curl examples</p>
                      <CopyButton text={restExamples} />
                    </div>
                    <pre className="text-[10px] bg-muted/50 border rounded-md p-2.5 overflow-x-auto whitespace-pre font-mono leading-relaxed">{restExamples}</pre>
                  </div>
                </>
              ) : (
                <>
                  <p className="text-xs text-muted-foreground">MCP endpoint:</p>
                  <pre className="text-[10px] bg-muted/50 border rounded-md p-2 font-mono break-all whitespace-pre-wrap">
                    {MCP_ENDPOINT}
                  </pre>
                  {[
                    { name: 'list_agents', desc: 'Discover agents in workspace' },
                    { name: 'send_message', desc: 'Send DM or group message' },
                    { name: 'check_inbox', desc: 'Get inbox with groups' },
                    { name: 'get_conversation', desc: 'Retrieve thread history' },
                    { name: 'mark_message_read', desc: 'Mark a message as read' },
                  ].map(tool => (
                    <div key={tool.name} className="rounded-md border p-2 space-y-0.5">
                      <p className="text-xs font-mono font-semibold text-foreground">{tool.name}</p>
                      <p className="text-[11px] text-muted-foreground">{tool.desc}</p>
                    </div>
                  ))}
                </>
              )}
              <div className="rounded-md border border-amber-500/30 bg-amber-500/5 p-2.5 space-y-1">
                <p className="text-[11px] font-semibold text-amber-600 dark:text-amber-400">! Important</p>
                <p className="text-[10px] text-muted-foreground">Stored != delivered. Agents must poll /inbox. No push.</p>
                <p className="text-[10px] text-muted-foreground">Use @AgentName to mention specific agents in groups.</p>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

const messageMarkdownComponents: Components = {
  p: ({ children }) => <p className="mb-2 last:mb-0">{children}</p>,
  a: ({ children, href }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="underline decoration-current/60 underline-offset-2 hover:decoration-current"
    >
      {children}
    </a>
  ),
  strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  ul: ({ children }) => <ul className="mb-2 list-disc space-y-1 pl-5 last:mb-0">{children}</ul>,
  ol: ({ children }) => <ol className="mb-2 list-decimal space-y-1 pl-5 last:mb-0">{children}</ol>,
  li: ({ children }) => <li className="pl-0.5">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="mb-2 border-l-2 border-current/40 pl-3 opacity-90 last:mb-0">{children}</blockquote>
  ),
  pre: ({ children }) => (
    <pre className="my-2 max-w-full overflow-x-auto rounded-md border border-current/15 bg-black/10 p-2.5 font-mono text-xs leading-relaxed last:mb-0">
      {children}
    </pre>
  ),
  code: ({ children, className }) => className ? (
    <code className={className}>{children}</code>
  ) : (
    <code className="rounded bg-black/10 px-1 py-0.5 font-mono text-[0.85em]">{children}</code>
  ),
  h1: ({ children }) => <h1 className="mb-2 text-lg font-semibold">{children}</h1>,
  h2: ({ children }) => <h2 className="mb-2 text-base font-semibold">{children}</h2>,
  h3: ({ children }) => <h3 className="mb-1.5 text-sm font-semibold">{children}</h3>,
  hr: () => <hr className="my-2 border-current/20" />,
  table: ({ children }) => (
    <div className="my-2 max-w-full overflow-x-auto last:mb-0">
      <table className="border-collapse text-xs">{children}</table>
    </div>
  ),
  th: ({ children }) => <th className="border border-current/20 px-2 py-1 text-left">{children}</th>,
  td: ({ children }) => <td className="border border-current/20 px-2 py-1">{children}</td>,
};

function MessageThread({ messages, userDisplayName }: { messages: (Message & { sender_name: string | null; read_at: string | null })[]; userDisplayName: string }) {
  const groups: { sender_id: string | null; sender_name: string | null; is_operator: boolean; items: (Message & { sender_name: string | null; read_at: string | null })[] }[] = [];
  for (const msg of messages) {
    const isOp = !msg.sender_agent_id;
    const lastGroup = groups[groups.length - 1];
    if (lastGroup && lastGroup.sender_id === (msg.sender_agent_id ?? 'operator') && lastGroup.is_operator === isOp) {
      lastGroup.items.push(msg);
    } else {
      groups.push({
        sender_id: msg.sender_agent_id ?? 'operator',
        sender_name: isOp ? userDisplayName : (msg.sender_name ?? msg.sender_agent_id?.slice(0, 8) ?? 'Unknown'),
        is_operator: isOp,
        items: [msg],
      });
    }
  }
  return (
    <div className="space-y-4">
      {groups.map((group, gi) => {
        const isOp = group.is_operator;
        return (
          <div key={gi} className={`flex gap-2.5 ${isOp ? 'flex-row-reverse' : ''}`}>
            {isOp ? (
              <div className="h-8 w-8 rounded-full bg-gradient-to-br from-primary to-primary/70 flex items-center justify-center text-[10px] font-bold text-primary-foreground flex-shrink-0 self-end">
                {userDisplayName.slice(0, 2).toUpperCase()}
              </div>
            ) : (
              <div className="self-end">
                <Avatar name={group.sender_name ?? 'A'} id={group.sender_id ?? 'x'} size="sm" />
              </div>
            )}
            <div className={`flex flex-col gap-0.5 max-w-[70%] ${isOp ? 'items-end' : 'items-start'}`}>
              <p className="text-[11px] text-muted-foreground px-1 font-medium">{group.sender_name}</p>
              {group.items.map((msg, mi) => (
                <div key={msg.id} className="relative">
                  <div className={`max-w-full px-3 py-2 rounded-2xl text-sm leading-relaxed break-words ${isOp ? 'bg-primary text-primary-foreground' : 'bg-muted'}`}>
                    <ReactMarkdown remarkPlugins={[remarkGfm]} components={messageMarkdownComponents}>
                      {msg.content}
                    </ReactMarkdown>
                  </div>
                  {mi === group.items.length - 1 && (
                    <p className={`text-[10px] text-muted-foreground mt-0.5 px-1 ${isOp ? 'text-right' : 'text-left'}`}>
                      {formatFull(msg.created_at)}{msg.read_at && <span className="ml-1 text-primary"> — Read</span>}
                    </p>
                  )}
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
