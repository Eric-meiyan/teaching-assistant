import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import {
  Bot,
  Brain,
  Check,
  ChevronRight,
  ChevronsUpDown,
  Copy,
  Download,
  FileImage,
  Files,
  FileText,
  FolderOpen,
  Home,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  PanelRightClose,
  Paperclip,
  Pencil,
  Plus,
  RotateCcw,
  Send,
  Settings,
  Square,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';

import { useSession } from '@/core/auth/client';
import { envConfigs } from '@/config';
import { apiDelete, apiGet, apiPut } from '@/lib/api-client';
import { readChatEventStream } from '@/lib/chat-events';
import { cn } from '@/lib/utils';
import { m } from '@/paraglide/messages.js';
import { AppLayout } from '@/components/app-layout';
import { ChatMarkdown } from '@/components/chat-markdown';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

export const Route = createFileRoute('/chat')({
  // `?c=<convId>` keeps the active conversation across reloads (feature #3/#4).
  // `?a=<agentId>` keeps the selected agent across reloads (agent switcher).
  validateSearch: (
    search: Record<string, unknown>
  ): { c?: string; a?: string } => ({
    c: typeof search.c === 'string' ? search.c : undefined,
    a: typeof search.a === 'string' ? search.a : undefined,
  }),
  head: () => ({
    meta: [{ title: `Chat · ${envConfigs.app_name}` }],
  }),
  component: ChatRoute,
});

// ChatPanel renders its own AppLayout so it can inject the conversation list
// into the single shared sidebar (one sidebar, not two — see ChatSidebar).
function ChatRoute() {
  return <ChatPanel />;
}

type Attachment = { url: string; name: string; isImage: boolean };

// An assistant turn is a sequence of parts in the order they streamed in: text
// segments interleaved with tool invocations (feature #12). A plain ReAct turn
// is often text → tool → text → tool → text, so ordered parts render faithfully
// instead of dumping every tool in one block. (#13 thinking reuses this.)
type ToolPart = {
  type: 'tool';
  id: string;
  name: string;
  status: 'running' | 'done';
  input?: unknown;
  output?: string;
};
type TextPart = { type: 'text'; text: string };
// The model's reasoning, shown in a collapsible card (feature #13). Kept out of
// `content` so copy/regenerate use only the answer, not the reasoning.
type ThinkingPart = { type: 'thinking'; text: string };
type MessagePart = TextPart | ToolPart | ThinkingPart;

type ChatMessage = {
  id: string;
  role: 'user' | 'assistant';
  // The plain answer text. For assistant turns this is the concatenation of the
  // text parts (copy/regenerate read it); for user + history messages it's the
  // whole message.
  content: string;
  // Ordered render parts for a *live* assistant turn (tools + text). History
  // replay has no parts (FastClaw returns only final text), so it falls back to
  // rendering `content`.
  parts?: MessagePart[];
  // Epoch ms for live messages; undefined for history (FastClaw stores no
  // per-message timestamp, so replayed turns simply show no time).
  createdAt?: number;
  // Attachments sent with a user message — shown in the bubble for the live
  // turn only (history replay returns text, so reloads won't show them).
  attachments?: Attachment[];
};

// A file staged in the composer before send.
type PendingFile = {
  id: string;
  name: string;
  dataUrl: string;
  isImage: boolean;
};

const MAX_FILE_MB = 10;
const MAX_FILE_BYTES = MAX_FILE_MB * 1024 * 1024; // 10 MB per file

type Conversation = {
  convId: string;
  title: string;
  preview: string;
  updatedAt: number;
};

// An agent the end user may switch to (from the server-side whitelist).
type AgentOption = { id: string; name: string };

// A downloadable workspace artifact produced in the current conversation.
type ProducedFile = { name: string; size: number; modTime: number };

function ChatPanel() {
  const { data: session } = useSession();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();
  const convId = search.c;

  // Agents the user may switch between (server-side whitelist). The active agent
  // comes from `?a=` when it's in the list, else the first agent.
  const agentsQuery = useQuery({
    queryKey: ['chat-agents'],
    queryFn: () => apiGet<{ agents: AgentOption[] }>('/api/chat/agents'),
    staleTime: Infinity,
    enabled: !!session?.user,
  });
  const agents = agentsQuery.data?.agents ?? [];
  const agentId =
    (search.a && agents.some((a) => a.id === search.a)
      ? search.a
      : undefined) ?? agents[0]?.id;

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [files, setFiles] = useState<PendingFile[]>([]);
  // A persistent (dismissible) notice when a picked file is rejected — replaces
  // the old silent skip so the user sees *which* file and *why* (feature #10).
  const [fileError, setFileError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Right-hand files panel collapse state, lifted here so a per-message
  // "文件" button can force the panel open (see handleOpenFiles).
  const [filesCollapsed, setFilesCollapsed] = useState(false);
  // Lets "Stop generation" (feature #6) abort the in-flight stream.
  const abortRef = useRef<AbortController | null>(null);

  // The conversation rail (feature #1). user-Key sessions are filtered to this
  // user server-side; we just render them.
  const sessionsQuery = useQuery({
    queryKey: ['chat-sessions', agentId],
    queryFn: () =>
      apiGet<{ conversations: Conversation[] }>(
        `/api/chat/sessions?agentId=${encodeURIComponent(agentId ?? '')}`
      ),
    staleTime: 10_000,
    enabled: !!session?.user && !!agentId,
  });
  const conversations = sessionsQuery.data?.conversations ?? [];

  // History of the active conversation (features #3/#4). Disabled for a brand-
  // new chat (no convId yet). Keyed by agent too — the same convId under a
  // different agent is a different upstream session.
  const historyQuery = useQuery({
    queryKey: ['chat-history', agentId, convId],
    queryFn: () =>
      apiGet<{ messages: { role: 'user' | 'assistant'; content: string }[] }>(
        `/api/chat/history?convId=${encodeURIComponent(convId ?? '')}&agentId=${encodeURIComponent(agentId ?? '')}`
      ),
    enabled: !!session?.user && !!convId && !!agentId,
  });

  // Files the agent produced in this conversation (zip / pdf / images / …),
  // surfaced in the sidebar for download. Refetched after each turn completes
  // (see streamChat's finally block) so a freshly-built artifact shows up.
  const filesQuery = useQuery({
    queryKey: ['chat-files', agentId, convId],
    queryFn: () =>
      apiGet<{ files: ProducedFile[] }>(
        `/api/chat/files?convId=${encodeURIComponent(convId ?? '')}&agentId=${encodeURIComponent(agentId ?? '')}`
      ),
    enabled: !!session?.user && !!convId && !!agentId,
  });
  const producedFiles = filesQuery.data?.files ?? [];

  // Sync loaded history → local messages ONLY when the conversation changes.
  // `syncedRef` guards against clobbering live-streamed messages (especially a
  // conversation we just created locally — see handleSend, which pre-claims it).
  const syncedRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!convId) {
      if (syncedRef.current !== undefined) {
        setMessages([]);
        syncedRef.current = undefined;
      }
      return;
    }
    if (syncedRef.current === convId) return;
    if (historyQuery.data) {
      setMessages(
        historyQuery.data.messages.map((m, i) => ({
          id: `h_${convId}_${i}`,
          role: m.role,
          content: m.content,
        }))
      );
      syncedRef.current = convId;
    }
  }, [convId, historyQuery.data]);

  // Keep the latest message in view as content streams in.
  useEffect(() => {
    scrollRef.current?.scrollTo({
      top: scrollRef.current.scrollHeight,
      behavior: 'smooth',
    });
  }, [messages]);

  function handleNewChat() {
    if (sending) return;
    syncedRef.current = undefined;
    setMessages([]);
    setInput('');
    setFiles([]);
    setFileError(null);
    navigate({ search: { a: agentId }, replace: false });
  }

  function handleSelect(id: string) {
    if (sending || id === convId) return;
    navigate({ search: { a: agentId, c: id }, replace: false });
  }

  // Switch the active agent: start a fresh chat (each agent has its own
  // conversations) and remember the choice in `?a=`.
  function handleSelectAgent(id: string) {
    if (sending || id === agentId) return;
    syncedRef.current = undefined;
    setMessages([]);
    setInput('');
    setFiles([]);
    setFileError(null);
    navigate({ search: { a: id }, replace: false });
  }

  // ── Rename / delete (feature #4) ──────────────────────────────────────
  const [renameTarget, setRenameTarget] = useState<Conversation | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<Conversation | null>(null);
  const [mutating, setMutating] = useState(false);

  function openRename(c: Conversation) {
    setRenameValue(c.title);
    setRenameTarget(c);
  }

  async function confirmRename() {
    const target = renameTarget;
    const title = renameValue.trim();
    if (!target || !title || mutating) return;
    setMutating(true);
    try {
      await apiPut(`/api/chat/sessions/${encodeURIComponent(target.convId)}`, {
        title,
        agentId,
      });
      await queryClient.invalidateQueries({ queryKey: ['chat-sessions'] });
      setRenameTarget(null);
    } catch {
      // Keep the dialog open so the user can retry; the rail is unchanged.
    } finally {
      setMutating(false);
    }
  }

  async function confirmDelete() {
    const target = deleteTarget;
    if (!target || mutating) return;
    setMutating(true);
    try {
      await apiDelete(
        `/api/chat/sessions/${encodeURIComponent(target.convId)}?agentId=${encodeURIComponent(agentId ?? '')}`
      );
      await queryClient.invalidateQueries({ queryKey: ['chat-sessions'] });
      // If we deleted the open conversation, drop back to a fresh chat.
      if (target.convId === convId) {
        syncedRef.current = undefined;
        setMessages([]);
        navigate({ search: { a: agentId }, replace: true });
      }
      setDeleteTarget(null);
    } catch {
      // Leave the dialog open on failure.
    } finally {
      setMutating(false);
    }
  }

  // Streams one assistant turn for `text`. `includeUserBubble` is false for
  // regenerate, which reuses the existing user message instead of adding one.
  async function runTurn(
    text: string,
    {
      includeUserBubble = true,
      attachments = [],
    }: { includeUserBubble?: boolean; attachments?: Attachment[] } = {}
  ) {
    if ((!text && attachments.length === 0) || sending || !agentId) return;

    // Brand-new chat: mint a conversation id and claim it so the history-sync
    // effect won't overwrite the messages we're about to stream.
    let cid = convId;
    if (!cid) {
      cid = newConvId();
      syncedRef.current = cid;
      navigate({ search: { a: agentId, c: cid }, replace: true });
    }

    const now = Date.now();
    const assistantId = `a_${messageSeq()}`;

    setMessages((prev) => {
      const withUser = includeUserBubble
        ? [
            ...prev,
            {
              id: `u_${messageSeq()}`,
              role: 'user' as const,
              content: text,
              createdAt: now,
              attachments: attachments.length ? attachments : undefined,
            },
          ]
        : prev;
      return [
        ...withUser,
        {
          id: assistantId,
          role: 'assistant' as const,
          content: '',
          createdAt: now,
        },
      ];
    });

    setSending(true);

    const controller = new AbortController();
    abortRef.current = controller;

    const updateAssistant = (fn: (m: ChatMessage) => ChatMessage) => {
      setMessages((prev) =>
        prev.map((msg) => (msg.id === assistantId ? fn(msg) : msg))
      );
    };

    // Append text to the last text part (or start one), keeping `content` — the
    // copy/regenerate source — in sync with the streamed text.
    const appendToAssistant = (chunk: string) => {
      updateAssistant((m) => {
        const parts = [...(m.parts ?? [])];
        const last = parts[parts.length - 1];
        if (last && last.type === 'text') {
          parts[parts.length - 1] = { ...last, text: last.text + chunk };
        } else {
          parts.push({ type: 'text', text: chunk });
        }
        return { ...m, parts, content: m.content + chunk };
      });
    };

    // Reasoning text (feature #13): accumulate into the trailing thinking part,
    // or start one. Never folded into `content` (it's not the answer).
    const appendThinking = (chunk: string) => {
      updateAssistant((m) => {
        const parts = [...(m.parts ?? [])];
        const last = parts[parts.length - 1];
        if (last && last.type === 'thinking') {
          parts[parts.length - 1] = { ...last, text: last.text + chunk };
        } else {
          parts.push({ type: 'thinking', text: chunk });
        }
        return { ...m, parts };
      });
    };

    // A tool started: push a running card at the current position so it renders
    // between the surrounding text (feature #12). De-dupe on id in case the
    // upstream re-emits the call.
    const startTool = (event: {
      id: string;
      name: string;
      input?: unknown;
    }) => {
      updateAssistant((m) => {
        const parts = m.parts ?? [];
        if (parts.some((p) => p.type === 'tool' && p.id === event.id)) return m;
        return {
          ...m,
          parts: [
            ...parts,
            {
              type: 'tool',
              id: event.id,
              name: event.name,
              status: 'running',
              input: event.input,
            },
          ],
        };
      });
    };

    // A tool finished: flip the matching card to done + attach its output. If no
    // matching start was seen (defensive), append a done card.
    const finishTool = (event: {
      id: string;
      name: string;
      output?: string;
    }) => {
      updateAssistant((m) => {
        const parts = m.parts ?? [];
        let matched = false;
        const next = parts.map((p) => {
          if (p.type === 'tool' && p.id === event.id) {
            matched = true;
            return { ...p, status: 'done' as const, output: event.output };
          }
          return p;
        });
        if (!matched) {
          next.push({
            type: 'tool',
            id: event.id,
            name: event.name,
            status: 'done',
            output: event.output,
          });
        }
        return { ...m, parts: next };
      });
    };

    try {
      // FastClaw keeps conversation history server-side (keyed on the session),
      // so we send only the new message — not the transcript.
      await streamChat(
        text,
        cid,
        (event) => {
          switch (event.kind) {
            case 'text':
              appendToAssistant(event.delta);
              break;
            case 'tool':
              if (event.status === 'running')
                startTool({
                  id: event.id,
                  name: event.name,
                  input: event.input,
                });
              else
                finishTool({
                  id: event.id,
                  name: event.name,
                  output: event.output,
                });
              break;
            case 'thinking':
              appendThinking(event.delta);
              break;
            case 'error':
              appendToAssistant(`\n\n_出错了：${event.message}_`);
              break;
            // 'done' needs no action — the stream simply ends.
            default:
              break;
          }
        },
        controller.signal,
        {
          agentId,
          // Images inline for vision; other files go as workspace attachments.
          images: attachments.filter((a) => a.isImage).map((a) => a.url),
          attachments: attachments
            .filter((a) => !a.isImage)
            .map((a) => ({ url: a.url, name: a.name })),
        }
      );
    } catch (err) {
      // A user-initiated stop is not an error — keep whatever streamed so far.
      if (!controller.signal.aborted) {
        appendToAssistant(
          `\n\n_出错了：${err instanceof Error ? err.message : String(err)}_`
        );
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setSending(false);
      // The rail's title/order updates after the turn (new chats appear here).
      queryClient.invalidateQueries({ queryKey: ['chat-sessions'] });
      // A turn may have produced downloadable artifacts — refresh the file list.
      queryClient.invalidateQueries({ queryKey: ['chat-files'] });
    }
  }

  function handleSend() {
    const text = input.trim();
    const attachments: Attachment[] = files.map((f) => ({
      url: f.dataUrl,
      name: f.name,
      isImage: f.isImage,
    }));
    if ((!text && attachments.length === 0) || sending) return;
    setInput('');
    setFiles([]);
    setFileError(null);
    void runTurn(text, { attachments });
  }

  // ── Attachments (feature #10) ─────────────────────────────────────────
  function handlePickFiles() {
    fileInputRef.current?.click();
  }

  async function handleFilesSelected(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    const picked: PendingFile[] = [];
    const tooBig: string[] = [];
    const unreadable: string[] = [];
    for (const file of Array.from(fileList)) {
      if (file.size > MAX_FILE_BYTES) {
        tooBig.push(`「${file.name || 'file'}」(${formatMB(file.size)} MB)`);
        continue;
      }
      try {
        const dataUrl = await readFileAsDataUrl(file);
        picked.push({
          id: `f_${messageSeq()}`,
          name: file.name || 'file',
          dataUrl,
          isImage: file.type.startsWith('image/'),
        });
      } catch {
        unreadable.push(`「${file.name || 'file'}」`);
      }
    }
    if (picked.length) setFiles((prev) => [...prev, ...picked]);

    // Surface a clear, persistent reason for anything we dropped.
    const notes: string[] = [];
    if (tooBig.length) {
      notes.push(`${tooBig.join('、')} 超过 ${MAX_FILE_MB} MB 上限，未添加`);
    }
    if (unreadable.length) {
      notes.push(`${unreadable.join('、')} 无法读取，未添加`);
    }
    setFileError(notes.length ? `${notes.join('；')}。` : null);

    // Reset the input so picking the same file again re-fires onChange.
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  function removeFile(id: string) {
    setFiles((prev) => prev.filter((f) => f.id !== id));
  }

  // Resend / 回填 (mirrors FastClaw's user-message action): drop this message's
  // text back into the composer so the user can tweak and re-send it. It does
  // NOT auto-send — and it overwrites any current draft, matching native chat.
  function handleResend(text: string) {
    if (sending) return;
    setInput(text);
    // Focus + move the caret to the end on the next frame (after the value
    // settles), so the user can immediately keep typing.
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
  }

  // Open the right-hand files panel (used by the per-assistant-message "文件"
  // button). The panel shows files produced across the whole conversation.
  function handleOpenFiles() {
    setFilesCollapsed(false);
  }

  function handleStop() {
    abortRef.current?.abort();
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    // Enter 发送，Shift+Enter 换行。
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  }

  const isEmpty = messages.length === 0;
  const historyLoading = !!convId && historyQuery.isLoading && isEmpty;
  const hasProducedFiles = producedFiles.length > 0;

  return (
    <AppLayout
      navItems={[]}
      footerNavItems={[
        {
          href: '/settings',
          label: m['common.systems.settings'](),
          icon: Settings,
        },
        {
          href: '/',
          label: m['common.systems.home'](),
          icon: Home,
          newTab: true,
        },
      ]}
      brand={envConfigs.app_name}
      brandHref="/chat"
      sidebarHeader={
        <AgentSwitcher
          agents={agents}
          activeId={agentId}
          disabled={sending}
          onSelect={handleSelectAgent}
        />
      }
      sidebarContent={
        <ChatSidebar
          conversations={conversations}
          activeConvId={convId}
          loading={sessionsQuery.isLoading}
          disabled={sending}
          onNewChat={handleNewChat}
          onSelect={handleSelect}
          onRename={openRename}
          onDelete={setDeleteTarget}
        />
      }
      rightPanel={
        <FilesPanel
          files={producedFiles}
          loading={filesQuery.isLoading}
          agentId={agentId}
          convId={convId}
          collapsed={filesCollapsed}
          onCollapsedChange={setFilesCollapsed}
        />
      }
    >
      {/* 对话区 — fills the layout's main area, scrolls internally */}
      <div className="flex h-full min-w-0 flex-col">
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto py-6">
          <div className="mx-auto w-full max-w-2xl px-4">
            {historyLoading ? (
              <div className="flex h-full items-center justify-center py-20">
                <Loader2 className="text-muted-foreground size-5 animate-spin" />
              </div>
            ) : isEmpty ? (
              <div className="flex h-[60vh] flex-col items-center justify-center text-center">
                <h1 className="text-3xl font-semibold tracking-tight md:text-4xl">
                  有什么可以帮你？
                </h1>
                <p className="text-muted-foreground mt-3 text-sm">
                  问我任何问题，我们这就开始。
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {messages.map((msg) => (
                  <MessageRow
                    key={msg.id}
                    message={msg}
                    pending={sending}
                    onResend={handleResend}
                    hasFiles={hasProducedFiles}
                    onOpenFiles={handleOpenFiles}
                  />
                ))}
              </div>
            )}
          </div>
        </div>

        {/* 输入区 */}
        <div className="mx-auto w-full max-w-2xl px-4">
          <div className="border-border bg-card focus-within:ring-ring/20 sticky bottom-0 mb-4 rounded-2xl border p-2 transition-shadow focus-within:ring-2">
            {/* Rejected-file notice — persists until dismissed or next send. */}
            {fileError && (
              <div className="border-destructive/30 bg-destructive/10 text-destructive mx-1 mb-2 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs">
                <span className="flex-1">{fileError}</span>
                <button
                  type="button"
                  onClick={() => setFileError(null)}
                  aria-label="Dismiss"
                  className="hover:text-destructive/80 shrink-0"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            )}

            {/* Staged attachments */}
            {files.length > 0 && (
              <div className="flex flex-wrap gap-2 px-1 pb-2">
                {files.map((f) => (
                  <FileChip
                    key={f.id}
                    file={f}
                    onRemove={() => removeFile(f.id)}
                  />
                ))}
              </div>
            )}

            <Textarea
              ref={textareaRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="给智能助教发消息…"
              rows={1}
              className="max-h-40 resize-none border-0 bg-transparent shadow-none focus-visible:ring-0"
            />
            <div className="flex items-center justify-between gap-2 px-1 pt-1">
              <div className="flex items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  hidden
                  onChange={(e) => void handleFilesSelected(e.target.files)}
                />
                <Button
                  size="icon"
                  variant="ghost"
                  onClick={handlePickFiles}
                  disabled={sending}
                  aria-label="Attach files"
                  title={`Attach files (up to ${MAX_FILE_MB} MB each)`}
                >
                  <Paperclip className="size-4" />
                </Button>
                <span className="text-muted-foreground hidden text-xs sm:inline">
                  Enter to send · Shift+Enter for newline
                </span>
              </div>
              {sending ? (
                <Button
                  size="icon"
                  variant="secondary"
                  onClick={handleStop}
                  aria-label="Stop generating"
                  title="Stop generating"
                >
                  <Square className="fill-current" />
                </Button>
              ) : (
                <Button
                  size="icon"
                  onClick={() => void handleSend()}
                  disabled={!input.trim() && files.length === 0}
                  aria-label="Send"
                >
                  <Send />
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Rename dialog */}
      <Dialog
        open={!!renameTarget}
        onOpenChange={(open) => !open && setRenameTarget(null)}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Rename conversation</DialogTitle>
            <DialogDescription>Give this chat a new title.</DialogDescription>
          </DialogHeader>
          <Input
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void confirmRename();
              }
            }}
            placeholder="Conversation title"
            autoFocus
            maxLength={200}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenameTarget(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => void confirmRename()}
              disabled={!renameValue.trim() || mutating}
            >
              {mutating ? <Loader2 className="animate-spin" /> : 'Save'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete confirm dialog */}
      <Dialog
        open={!!deleteTarget}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete conversation</DialogTitle>
            <DialogDescription>
              Delete “{deleteTarget?.title || 'this conversation'}”? This can't
              be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteTarget(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => void confirmDelete()}
              disabled={mutating}
            >
              {mutating ? <Loader2 className="animate-spin" /> : 'Delete'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AppLayout>
  );
}

// The sidebar header: the active agent + a dropdown to switch (agent switcher).
// Renders a static label when only one agent is exposed (nothing to switch to).
function AgentSwitcher({
  agents,
  activeId,
  disabled,
  onSelect,
}: {
  agents: AgentOption[];
  activeId?: string;
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  const active = agents.find((a) => a.id === activeId);
  const label = active?.name ?? agents[0]?.name ?? 'Assistant';

  const badge = (
    <span className="bg-primary text-primary-foreground flex size-7 shrink-0 items-center justify-center rounded-md">
      <Bot className="size-4" />
    </span>
  );

  if (agents.length <= 1) {
    return (
      <div className="flex items-center gap-2 px-2 py-1.5">
        {badge}
        <span className="truncate text-sm font-medium">{label}</span>
      </div>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={disabled}
        className="hover:bg-sidebar-accent hover:text-sidebar-accent-foreground flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left focus-visible:outline-none disabled:opacity-60"
        aria-label="Switch agent"
      >
        {badge}
        <span className="flex-1 truncate text-sm font-medium">{label}</span>
        <ChevronsUpDown className="text-muted-foreground size-4 shrink-0" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        {agents.map((a) => (
          <DropdownMenuItem key={a.id} onClick={() => onSelect(a.id)}>
            <Bot className="size-4" />
            <span className="flex-1 truncate">{a.name}</span>
            {a.id === activeId && <Check className="size-4" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// The single sidebar's body: New chat + the conversation list. Rendered inside
// the shared AppSidebar's content slot (no aside/border/width of its own — the
// Sidebar primitive provides the chrome, collapse toggle, and mobile drawer).
function ChatSidebar({
  conversations,
  activeConvId,
  loading,
  disabled,
  onNewChat,
  onSelect,
  onRename,
  onDelete,
}: {
  conversations: Conversation[];
  activeConvId?: string;
  loading: boolean;
  disabled: boolean;
  onNewChat: () => void;
  onSelect: (convId: string) => void;
  onRename: (conv: Conversation) => void;
  onDelete: (conv: Conversation) => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="px-2 pb-2">
        <Button
          variant="outline"
          className="w-full justify-start gap-2"
          onClick={onNewChat}
          disabled={disabled}
        >
          <Plus className="size-4" />
          New chat
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {loading ? (
          <div className="flex justify-center py-6">
            <Loader2 className="text-muted-foreground size-4 animate-spin" />
          </div>
        ) : conversations.length === 0 ? (
          <p className="text-muted-foreground px-2 py-6 text-center text-xs">
            No conversations yet.
          </p>
        ) : (
          <ul className="space-y-1">
            {conversations.map((c) => (
              <li key={c.convId} className="group/row relative">
                <button
                  type="button"
                  onClick={() => onSelect(c.convId)}
                  disabled={disabled}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-md py-2 pr-8 pl-2 text-left text-sm',
                    'hover:bg-accent hover:text-accent-foreground disabled:opacity-60',
                    c.convId === activeConvId &&
                      'bg-accent text-accent-foreground'
                  )}
                >
                  <MessageSquare className="size-4 shrink-0 opacity-70" />
                  <span className="truncate">{c.title || 'New chat'}</span>
                </button>

                {/* ⋯ rename / delete — shown on row hover or when open */}
                <DropdownMenu>
                  <DropdownMenuTrigger
                    disabled={disabled}
                    className={cn(
                      'absolute top-1.5 right-1 flex size-6 items-center justify-center rounded-md',
                      'text-muted-foreground hover:bg-background/80 hover:text-foreground',
                      'opacity-0 group-hover/row:opacity-100 data-[state=open]:opacity-100',
                      'focus-visible:opacity-100 focus-visible:outline-none'
                    )}
                    aria-label="Conversation options"
                  >
                    <MoreHorizontal className="size-4" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onClick={() => onRename(c)}>
                      <Pencil className="size-4" />
                      Rename
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      variant="destructive"
                      onClick={() => onDelete(c)}
                    >
                      <Trash2 className="size-4" />
                      Delete
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

// ── 右侧文件面板 (feature: 文件查看区) ───────────────────────────────────────
// Artifacts the agent produced in the active conversation. Moved out of the
// left sidebar's footer into its own collapsible RIGHT rail (mirrors the left
// sidebar's collapse UX). Collapsed → a narrow rail with a file icon + count
// badge to reopen; expanded → the list with click-to-preview (image / pdf /
// text inline via the download endpoint's `inline=1` mode) + per-file download.
// Office files (pptx/docx/xlsx) and binaries aren't browser-renderable, so they
// fall through to download-only. Desktop only — on mobile the panel is hidden
// to keep the chat column full-width (the left sidebar is already a drawer).
const PREVIEW_IMAGE_EXTS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'bmp',
  'avif',
  'ico',
]);
const PREVIEW_TEXT_EXTS = new Set([
  'txt',
  'md',
  'markdown',
  'json',
  'csv',
  'tsv',
  'log',
  'yaml',
  'yml',
  'xml',
  'html',
  'htm',
  'css',
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'py',
  'go',
  'rs',
  'java',
  'c',
  'cc',
  'cpp',
  'h',
  'hpp',
  'sh',
  'bash',
  'sql',
  'toml',
  'ini',
  'conf',
  'env',
  'rb',
  'php',
  'kt',
  'swift',
  'r',
  'lua',
  'pl',
]);

function fileExt(name: string): string {
  const i = name.lastIndexOf('.');
  return i >= 0 ? name.slice(i + 1).toLowerCase() : '';
}

type PreviewKind = 'image' | 'pdf' | 'text' | 'none';
function previewKind(name: string): PreviewKind {
  const ext = fileExt(name);
  if (PREVIEW_IMAGE_EXTS.has(ext)) return 'image';
  if (ext === 'pdf') return 'pdf';
  if (PREVIEW_TEXT_EXTS.has(ext)) return 'text';
  return 'none';
}

function FilesPanel({
  files,
  loading,
  agentId,
  convId,
  collapsed,
  onCollapsedChange,
}: {
  files: ProducedFile[];
  loading: boolean;
  agentId?: string;
  convId?: string;
  collapsed: boolean;
  onCollapsedChange: (v: boolean) => void;
}) {
  const setCollapsed = onCollapsedChange;
  const [preview, setPreview] = useState<ProducedFile | null>(null);

  // Nothing produced yet (or no active conversation) → render nothing at all.
  if (!agentId || !convId || (files.length === 0 && !loading)) return null;

  const dl = (name: string, inline = false) =>
    `/api/chat/download?convId=${encodeURIComponent(convId)}&agentId=${encodeURIComponent(agentId)}&name=${encodeURIComponent(name)}${inline ? '&inline=1' : ''}`;
  const dlAll = `/api/chat/download?convId=${encodeURIComponent(convId)}&agentId=${encodeURIComponent(agentId)}&all=1`;

  // Collapsed → narrow rail with a reopen button (desktop only). Full inset
  // height; the button sits in an h-14 band so it lines up with the top bar.
  if (collapsed) {
    return (
      <div className="border-border/60 hidden h-full w-12 shrink-0 flex-col items-center border-l md:flex">
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          className="text-muted-foreground hover:bg-accent hover:text-accent-foreground relative mt-[13px] flex size-9 items-center justify-center rounded-md"
          title="展开文件面板"
          aria-label="展开文件面板"
        >
          <Files className="size-5" />
          {files.length > 0 && (
            <span className="bg-primary text-primary-foreground absolute -top-0.5 -right-0.5 flex min-w-4 items-center justify-center rounded-full px-1 text-[10px] leading-4">
              {files.length}
            </span>
          )}
        </button>
      </div>
    );
  }

  return (
    <>
      <aside className="border-border/60 hidden h-full w-72 shrink-0 flex-col border-l md:flex">
        {/* h-14 + border-b mirrors the layout's top header so the two top bars
            sit at the same height (no floating top edge). */}
        <div className="flex h-14 shrink-0 items-center justify-between border-b px-3">
          <span className="text-sm font-medium">
            文件{files.length > 0 ? ` (${files.length})` : ''}
          </span>
          <div className="flex items-center gap-1">
            {files.length > 1 && (
              <a
                href={dlAll}
                className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex size-7 items-center justify-center rounded-md"
                title="打包下载全部"
                aria-label="打包下载全部"
              >
                <Download className="size-4" />
              </a>
            )}
            <button
              type="button"
              onClick={() => setCollapsed(true)}
              className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex size-7 items-center justify-center rounded-md"
              title="收起文件面板"
              aria-label="收起文件面板"
            >
              <PanelRightClose className="size-4" />
            </button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {loading && files.length === 0 ? (
            <div className="flex justify-center py-6">
              <Loader2 className="text-muted-foreground size-4 animate-spin" />
            </div>
          ) : files.length === 0 ? (
            <p className="text-muted-foreground px-2 py-6 text-center text-xs">
              本次对话还没有产出文件。
            </p>
          ) : (
            <ul className="space-y-0.5">
              {files.map((f) => {
                const canPreview = previewKind(f.name) !== 'none';
                const isImage = previewKind(f.name) === 'image';
                return (
                  <li key={f.name} className="group/file relative">
                    <button
                      type="button"
                      onClick={() => canPreview && setPreview(f)}
                      className={cn(
                        'flex w-full items-center gap-2 rounded-md py-1.5 pr-8 pl-2 text-left text-sm',
                        canPreview
                          ? 'hover:bg-accent hover:text-accent-foreground cursor-pointer'
                          : 'cursor-default'
                      )}
                      title={
                        canPreview
                          ? `预览 ${f.name}`
                          : `${f.name}（此类型不支持预览，可下载）`
                      }
                    >
                      {isImage ? (
                        <FileImage className="size-4 shrink-0 opacity-70" />
                      ) : (
                        <FileText className="size-4 shrink-0 opacity-70" />
                      )}
                      <span className="min-w-0 flex-1 truncate">{f.name}</span>
                      <span className="text-muted-foreground shrink-0 text-[10px]">
                        {formatFileSize(f.size)}
                      </span>
                    </button>
                    <a
                      href={dl(f.name)}
                      onClick={(e) => e.stopPropagation()}
                      className="text-muted-foreground hover:bg-background/80 hover:text-foreground absolute top-1 right-1 flex size-6 items-center justify-center rounded-md opacity-0 transition-opacity group-hover/file:opacity-100"
                      title="下载"
                      aria-label={`下载 ${f.name}`}
                    >
                      <Download className="size-3.5" />
                    </a>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>

      <FilePreviewDialog
        file={preview}
        previewUrl={preview ? dl(preview.name, true) : ''}
        downloadUrl={preview ? dl(preview.name) : ''}
        onClose={() => setPreview(null)}
      />
    </>
  );
}

// Modal preview for one produced file. Image → <img>, PDF → <iframe> (both via
// the inline-serving download endpoint), text/code → fetched + rendered (md
// formatted, everything else as monospace). Unknown types show download-only.
function FilePreviewDialog({
  file,
  previewUrl,
  downloadUrl,
  onClose,
}: {
  file: ProducedFile | null;
  previewUrl: string;
  downloadUrl: string;
  onClose: () => void;
}) {
  const kind = file ? previewKind(file.name) : 'none';
  return (
    <Dialog open={!!file} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle className="truncate pr-8">{file?.name}</DialogTitle>
          <DialogDescription>
            {file ? formatFileSize(file.size) : ''}
          </DialogDescription>
        </DialogHeader>
        {file && (
          <div className="min-h-[160px]">
            {kind === 'image' ? (
              <img
                src={previewUrl}
                alt={file.name}
                className="mx-auto max-h-[70vh] w-auto rounded-md object-contain"
              />
            ) : kind === 'pdf' ? (
              <iframe
                src={previewUrl}
                title={file.name}
                className="h-[70vh] w-full rounded-md border"
              />
            ) : kind === 'text' ? (
              <TextPreview url={previewUrl} name={file.name} size={file.size} />
            ) : (
              <p className="text-muted-foreground py-10 text-center text-sm">
                此类型暂不支持在线预览，请下载后查看。
              </p>
            )}
          </div>
        )}
        <DialogFooter>
          <a
            href={downloadUrl}
            className={cn(buttonVariants({ variant: 'outline' }), 'gap-2')}
          >
            <Download className="size-4" />
            下载
          </a>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// Fetches a text artifact and renders it. Caps at 1 MB (bigger → download
// hint) and trims the rendered slice so a huge log can't freeze the dialog.
function TextPreview({
  url,
  name,
  size,
}: {
  url: string;
  name: string;
  size: number;
}) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const MAX_BYTES = 1_000_000;

  useEffect(() => {
    if (size > MAX_BYTES) {
      setError('文件较大，建议下载后查看。');
      return;
    }
    let cancelled = false;
    setText(null);
    setError(null);
    fetch(url, { credentials: 'same-origin' })
      .then((r) =>
        r.ok ? r.text() : Promise.reject(new Error(String(r.status)))
      )
      .then((t) => {
        if (!cancelled) setText(t.slice(0, 200_000));
      })
      .catch(() => {
        if (!cancelled) setError('加载失败，请改用下载。');
      });
    return () => {
      cancelled = true;
    };
  }, [url, size]);

  if (error) {
    return (
      <p className="text-muted-foreground py-10 text-center text-sm">{error}</p>
    );
  }
  if (text === null) {
    return (
      <div className="flex justify-center py-10">
        <Loader2 className="text-muted-foreground size-4 animate-spin" />
      </div>
    );
  }

  const ext = fileExt(name);
  const isMarkdown = ext === 'md' || ext === 'markdown';
  return (
    <div className="bg-muted/30 max-h-[70vh] overflow-auto rounded-md border">
      {isMarkdown ? (
        <div className="p-4">
          <ChatMarkdown content={text} />
        </div>
      ) : (
        <pre className="p-4 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap">
          {text}
        </pre>
      )}
    </div>
  );
}

function MessageRow({
  message,
  pending,
  onResend,
  hasFiles,
  onOpenFiles,
}: {
  message: ChatMessage;
  pending: boolean;
  // Refill the composer with this message's text (user-message action).
  onResend: (text: string) => void;
  // Whether the conversation has produced any downloadable files.
  hasFiles: boolean;
  // Open the right-hand files panel (assistant-message action).
  onOpenFiles: () => void;
}) {
  const isUser = message.role === 'user';
  const parts = !isUser ? message.parts : undefined;
  const hasParts = !!parts && parts.length > 0;
  // 3-dot indicator only while the assistant turn is truly empty (no text, no
  // tool yet).
  const isStreaming =
    !isUser && pending && !hasParts && message.content.length === 0;

  return (
    <div
      className={cn('group/msg flex', isUser ? 'justify-end' : 'justify-start')}
    >
      <div
        className={cn(
          'flex min-w-0 flex-col gap-1',
          isUser ? 'max-w-[80%] items-end' : 'w-full max-w-full'
        )}
      >
        <div
          className={cn(
            'min-w-0 rounded-2xl px-4 py-2.5 text-sm',
            isUser
              ? 'bg-primary/10 dark:bg-primary/15 text-foreground rounded-br-md'
              : 'bg-muted text-foreground rounded-bl-md'
          )}
        >
          {isUser ? (
            <div className="space-y-2">
              {message.attachments && message.attachments.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {message.attachments.map((a, i) => (
                    <AttachmentPreview key={i} attachment={a} />
                  ))}
                </div>
              )}
              {message.content && (
                <p className="break-words whitespace-pre-wrap">
                  {message.content}
                </p>
              )}
            </div>
          ) : isStreaming ? (
            <div className="flex items-center gap-1 py-1">
              <span
                className="typing-dot bg-muted-foreground/60 inline-block size-2 rounded-full"
                style={{ animationDelay: '0ms' }}
              />
              <span
                className="typing-dot bg-muted-foreground/60 inline-block size-2 rounded-full"
                style={{ animationDelay: '200ms' }}
              />
              <span
                className="typing-dot bg-muted-foreground/60 inline-block size-2 rounded-full"
                style={{ animationDelay: '400ms' }}
              />
            </div>
          ) : hasParts ? (
            <div className="space-y-2">{renderParts(parts!, pending)}</div>
          ) : (
            <ChatMarkdown content={message.content} />
          )}
        </div>

        {/* Action row (mirrors FastClaw native chat). Reveals on hover.
            user      → copy · resend(回填) · time
            assistant → copy · files · time
            Timestamp keeps a title= with the full date for discoverability. */}
        {!isStreaming && (message.content.length > 0 || message.createdAt) && (
          <div
            className={cn(
              'flex items-center gap-2',
              isUser && 'flex-row-reverse'
            )}
          >
            {message.content.length > 0 && (
              <CopyButton text={message.content} />
            )}
            {isUser ? (
              message.content.length > 0 && (
                <button
                  type="button"
                  onClick={() => onResend(message.content)}
                  aria-label="Resend (refills the composer)"
                  title="重新发送（回填到输入框）"
                  className={cn(
                    'text-muted-foreground hover:text-foreground inline-flex items-center gap-1',
                    'rounded px-1 py-0.5 text-xs transition-opacity',
                    'opacity-0 group-hover/msg:opacity-100 focus-visible:opacity-100'
                  )}
                >
                  <RotateCcw className="size-3" />
                </button>
              )
            ) : (
              hasFiles && (
                <button
                  type="button"
                  onClick={onOpenFiles}
                  aria-label="View produced files"
                  title="查看本次对话产出的文件"
                  className={cn(
                    'text-muted-foreground hover:text-foreground inline-flex items-center gap-1',
                    'rounded px-1 py-0.5 text-xs transition-opacity',
                    'opacity-0 group-hover/msg:opacity-100 focus-visible:opacity-100'
                  )}
                >
                  <FolderOpen className="size-3" />
                  文件
                </button>
              )
            )}
            {message.createdAt != null && (
              <span
                title={new Date(message.createdAt).toLocaleString()}
                className={cn(
                  'text-muted-foreground text-[11px] transition-opacity',
                  'opacity-0 group-hover/msg:opacity-100'
                )}
              >
                {formatTime(message.createdAt)}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// The model's reasoning (feature #13). Collapsed by default — reasoning is
// secondary to the answer; expand to read it. Shows a faint pulse while the
// turn is still streaming. Mirrors the "thinking" disclosure in native chat.
function ThinkingCard({
  text,
  streaming,
}: {
  text: string;
  streaming: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="bg-background/60 rounded-lg border text-sm">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="hover:bg-muted/50 flex w-full items-center gap-2 px-3 py-2 text-left"
      >
        <Brain
          className={cn(
            'text-muted-foreground size-3.5 shrink-0',
            streaming && 'animate-pulse'
          )}
        />
        <span className="text-muted-foreground text-xs">思考过程</span>
        <ChevronRight
          className={cn(
            'text-muted-foreground ml-auto size-3.5 shrink-0 transition-transform',
            open && 'rotate-90'
          )}
        />
      </button>
      {open && (
        <div className="border-t px-3 py-2">
          <div className="text-muted-foreground text-xs leading-6 whitespace-pre-wrap">
            {text}
          </div>
        </div>
      )}
    </div>
  );
}

// Render an assistant turn's ordered parts (feature #12/#13). Runs of
// *consecutive* tool invocations are bundled into one collapsible header
// (mirrors FastClaw's tool-round bundling) so a long ReAct turn doesn't
// explode into a wall of cards; text/thinking parts break a run.
function renderParts(parts: MessagePart[], pending: boolean): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.type === 'tool') {
      const run: ToolPart[] = [part];
      while (i + 1 < parts.length && parts[i + 1].type === 'tool') {
        run.push(parts[i + 1] as ToolPart);
        i++;
      }
      out.push(
        run.length === 1 ? (
          <ToolCard key={run[0].id} part={run[0]} />
        ) : (
          <ToolGroupCard key={`tg-${run[0].id}`} parts={run} />
        )
      );
    } else if (part.type === 'thinking') {
      if (part.text)
        out.push(
          <ThinkingCard key={`p-${i}`} text={part.text} streaming={pending} />
        );
    } else if (part.text) {
      out.push(<ChatMarkdown key={`p-${i}`} content={part.text} />);
    }
  }
  return out;
}

// Several consecutive tool calls in one ReAct round, folded behind a single
// header. Collapsed by default; expanding reveals each tool's own ToolCard.
function ToolGroupCard({ parts }: { parts: ToolPart[] }) {
  const [open, setOpen] = useState(false);
  const running = parts.some((p) => p.status === 'running');
  const doneCount = parts.filter((p) => p.status === 'done').length;

  return (
    <div className="bg-background/60 rounded-lg border text-sm">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="hover:bg-muted/50 flex w-full items-center gap-2 px-3 py-2 text-left"
      >
        {running ? (
          <Loader2 className="text-muted-foreground size-3.5 shrink-0 animate-spin" />
        ) : (
          <Check className="size-3.5 shrink-0 text-emerald-500" />
        )}
        <Wrench className="text-muted-foreground size-3.5 shrink-0" />
        <span className="text-xs">
          {running
            ? `调用工具中…（${doneCount}/${parts.length}）`
            : `调用了 ${parts.length} 个工具`}
        </span>
        <ChevronRight
          className={cn(
            'text-muted-foreground ml-auto size-3.5 shrink-0 transition-transform',
            open && 'rotate-90'
          )}
        />
      </button>
      {open && (
        <div className="space-y-2 border-t px-3 py-2">
          {parts.map((p) => (
            <ToolCard key={p.id} part={p} />
          ))}
        </div>
      )}
    </div>
  );
}

// A single tool the agent invoked (feature #12). Collapsed by default — header
// shows the tool name + status; expand to inspect the JSON input and the raw
// output. Mirrors the "step" cards in FastClaw's native chat.
function ToolCard({ part }: { part: ToolPart }) {
  const [open, setOpen] = useState(false);
  const running = part.status === 'running';
  const inputStr = formatToolPayload(part.input);
  const hasDetail = !!inputStr || !!part.output;

  return (
    <div className="bg-background/60 rounded-lg border text-sm">
      <button
        type="button"
        onClick={() => hasDetail && setOpen((o) => !o)}
        disabled={!hasDetail}
        className={cn(
          'flex w-full items-center gap-2 px-3 py-2 text-left',
          hasDetail && 'hover:bg-muted/50'
        )}
      >
        {running ? (
          <Loader2 className="text-muted-foreground size-3.5 shrink-0 animate-spin" />
        ) : (
          <Check className="size-3.5 shrink-0 text-emerald-500" />
        )}
        <Wrench className="text-muted-foreground size-3.5 shrink-0" />
        <span className="truncate font-mono text-xs">{part.name}</span>
        <span className="text-muted-foreground ml-auto shrink-0 text-[11px]">
          {running ? '运行中…' : '完成'}
        </span>
        {hasDetail && (
          <ChevronRight
            className={cn(
              'text-muted-foreground size-3.5 shrink-0 transition-transform',
              open && 'rotate-90'
            )}
          />
        )}
      </button>
      {open && hasDetail && (
        <div className="space-y-2 border-t px-3 py-2">
          {inputStr && (
            <div>
              <div className="text-muted-foreground mb-1 text-[11px] tracking-wide uppercase">
                Input
              </div>
              <pre className="bg-muted overflow-x-auto rounded p-2 text-xs">
                {inputStr}
              </pre>
            </div>
          )}
          {part.output && (
            <div>
              <div className="text-muted-foreground mb-1 text-[11px] tracking-wide uppercase">
                Output
              </div>
              <pre className="bg-muted max-h-64 overflow-auto rounded p-2 text-xs whitespace-pre-wrap">
                {part.output}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard blocked (insecure context / permissions) — silently ignore.
    }
  }

  return (
    <button
      type="button"
      onClick={() => void copy()}
      aria-label="Copy message"
      className={cn(
        'text-muted-foreground hover:text-foreground inline-flex items-center gap-1',
        'rounded px-1 py-0.5 text-xs transition-opacity',
        'opacity-0 group-hover/msg:opacity-100 focus-visible:opacity-100'
      )}
    >
      {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

// A staged file in the composer, with a remove affordance (feature #10).
function FileChip({
  file,
  onRemove,
}: {
  file: PendingFile;
  onRemove: () => void;
}) {
  return (
    <div className="relative">
      {file.isImage ? (
        <img
          src={file.dataUrl}
          alt={file.name}
          className="size-16 rounded-lg border object-cover"
        />
      ) : (
        <div className="bg-muted flex h-16 w-36 items-center gap-2 rounded-lg border px-2">
          <FileText className="text-muted-foreground size-5 shrink-0" />
          <span className="truncate text-xs">{file.name}</span>
        </div>
      )}
      <button
        type="button"
        onClick={onRemove}
        aria-label="Remove attachment"
        className="bg-background text-muted-foreground hover:text-foreground absolute -top-1.5 -right-1.5 flex size-5 items-center justify-center rounded-full border"
      >
        <X className="size-3" />
      </button>
    </div>
  );
}

// A sent attachment rendered inside a user bubble (feature #10).
function AttachmentPreview({ attachment }: { attachment: Attachment }) {
  if (attachment.isImage) {
    return (
      <img
        src={attachment.url}
        alt={attachment.name}
        className="max-h-48 rounded-lg border object-contain"
      />
    );
  }
  return (
    <div className="bg-background/10 flex items-center gap-2 rounded-lg border px-2 py-1.5 text-xs">
      <FileText className="size-4 shrink-0" />
      <span className="max-w-48 truncate">{attachment.name}</span>
    </div>
  );
}

// ── Helpers ───────────────────────────────────────────────────────────────

let _seq = 0;
function messageSeq() {
  _seq += 1;
  return `${_seq}_${performanceNow()}`;
}

function performanceNow() {
  return typeof performance !== 'undefined' ? Math.round(performance.now()) : 0;
}

// Read a File into a base64 data URL (feature #10). FastClaw accepts these
// directly and materializes them server-side.
function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsDataURL(file);
  });
}

// Human-readable MB for the rejected-file notice (feature #10).
function formatMB(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

// Compact size label for the produced-files list (B / KB / MB).
function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Render a tool's input/output payload for the collapsible card (feature #12).
// Strings pass through; objects are pretty-printed JSON.
function formatToolPayload(v: unknown): string {
  if (v == null) return '';
  // Tool arguments arrive as a JSON string — pretty-print it when it parses,
  // otherwise show the raw string. Non-strings are stringified directly.
  if (typeof v === 'string') {
    const s = v.trim();
    if (s.startsWith('{') || s.startsWith('[')) {
      try {
        return JSON.stringify(JSON.parse(s), null, 2);
      } catch {
        return v;
      }
    }
    return v;
  }
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

// Local HH:MM for a message timestamp (feature #8).
function formatTime(ts: number) {
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

// A fresh conversation id (browser-side). Matches the server's safe-charset
// rule (see isValidConvId in fastclaw-server.ts).
function newConvId() {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  return `c-${performanceNow()}-${messageSeq()}`.replace(/[^A-Za-z0-9_-]/g, '');
}

// Calls the server proxy /api/chat and streams back our unified ChatEvent
// reply, invoking onEvent for each event. The proxy has already translated
// FastClaw's private wire format — this UI never sees it.
async function streamChat(
  message: string,
  convId: string,
  onEvent: Parameters<typeof readChatEventStream>[1],
  signal?: AbortSignal,
  payload?: {
    agentId?: string;
    images?: string[];
    attachments?: { url: string; name: string }[];
  }
): Promise<void> {
  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message,
      convId,
      ...(payload?.agentId ? { agentId: payload.agentId } : {}),
      ...(payload?.images?.length ? { images: payload.images } : {}),
      ...(payload?.attachments?.length
        ? { attachments: payload.attachments }
        : {}),
    }),
    signal,
  });

  // Errors come back as the JSON envelope { code, message } (not a stream).
  const contentType = res.headers.get('content-type') ?? '';
  if (!res.ok || !contentType.includes('text/event-stream') || !res.body) {
    const json = await res.json().catch(() => null);
    throw new Error(json?.message || `请求失败 (${res.status})`);
  }

  await readChatEventStream(res.body, onEvent, signal);
}
