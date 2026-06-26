import { createFileRoute } from '@tanstack/react-router';

import { getAuth } from '@/core/auth';
import type { ChatEvent } from '@/lib/chat-events';
import {
  fastclawConfigured,
  fastclawFetch,
  isValidConvId,
  resolveAgentId,
  sessionKey,
} from '@/lib/fastclaw-server';
import { respErr } from '@/lib/resp';

// POST /api/chat — server-side proxy to the self-hosted FastClaw gateway.
//
// Why a proxy instead of calling FastClaw from the browser:
//   - The FastClaw API key stays server-side (env), never in the bundle.
//   - The session key is derived from the *authenticated* shipany user, so a
//     user can only read/write their own thread — the client can't forge it.
//   - The browser never talks to FastClaw directly (no CORS), and never sees
//     FastClaw's private wire format (see the translation wall below).
//
// Protocol: we call FastClaw's NATIVE /api/chat/stream (not the OpenAI-
// compatible /v1) because only the native stream carries tool-call /
// thinking events and has companion session/history endpoints. That stream
// is a PRIVATE FastClaw contract with no stability guarantee — so ALL
// knowledge of it is confined to this file. See docs/fastclaw-native-api.md.

// ── The translation wall ───────────────────────────────────────────────
// Everything FastClaw-specific lives in translate(). The UI consumes only
// ChatEvent. To swap backends or absorb a FastClaw format change, rewrite
// ONLY this function — no UI component changes.
type FastclawEvent = {
  seq?: number;
  type?: string;
  data?: Record<string, unknown>;
};

function asString(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v == null) return '';
  return JSON.stringify(v);
}

function translate(raw: FastclawEvent): ChatEvent | null {
  const d = raw.data ?? {};
  switch (raw.type) {
    case 'content_delta':
      return { kind: 'text', delta: asString(d.delta) };
    case 'tool_call':
      return {
        kind: 'tool',
        status: 'running',
        id: asString(d.id ?? d.name),
        name: asString(d.name) || 'tool',
        input: d.args ?? d.arguments,
      };
    case 'tool_result':
      return {
        kind: 'tool',
        status: 'done',
        id: asString(d.id ?? d.name),
        name: asString(d.name) || 'tool',
        output: asString(d.output ?? d.result),
      };
    case 'thinking':
      // FastClaw stores reasoning under `thinking`; tolerate text/delta too so
      // whichever field the (pending) backend emit uses still lands. NOTE: as
      // of today FastClaw emits NO thinking event — this fires only once the
      // backend change (batched with #14/#15) ships. See docs/fastclaw-native-api.md.
      return {
        kind: 'thinking',
        delta: asString(d.thinking ?? d.text ?? d.delta),
      };
    case 'error':
    case 'errors':
      return {
        kind: 'error',
        message: asString(d.message) || 'FastClaw error',
      };
    case 'done':
      return { kind: 'done' };
    // Dropped on purpose (UI doesn't need them yet): `content` (final sealed
    // text — already accumulated from content_delta), `iteration*`, `steer`,
    // `planMode`, `subagent*`. Add cases here when a feature needs them.
    default:
      return null;
  }
}

type WireAttachment = { url: string; name?: string };
type ChatRequestBody = {
  message?: string;
  convId?: string;
  agentId?: unknown;
  images?: unknown;
  attachments?: unknown;
};

// Attachment guards — the bytes are inline base64 data URLs, so cap count and
// size to keep one turn's POST body sane. FastClaw materializes them into the
// session workspace itself (see docs/fastclaw-native-api.md).
const MAX_ATTACHMENTS = 10;
const MAX_URL_LEN = 20_000_000; // ~15 MB once base64-encoded

function isAllowedUrl(u: string): boolean {
  return (
    u.startsWith('data:') || u.startsWith('http://') || u.startsWith('https://')
  );
}

function sanitizeImages(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== 'string' || x.length > MAX_URL_LEN || !isAllowedUrl(x))
      continue;
    out.push(x);
    if (out.length >= MAX_ATTACHMENTS) break;
  }
  return out;
}

function sanitizeAttachments(v: unknown): WireAttachment[] {
  if (!Array.isArray(v)) return [];
  const out: WireAttachment[] = [];
  for (const x of v) {
    if (!x || typeof x !== 'object') continue;
    const url = (x as { url?: unknown }).url;
    const name = (x as { name?: unknown }).name;
    if (
      typeof url !== 'string' ||
      url.length > MAX_URL_LEN ||
      !isAllowedUrl(url)
    )
      continue;
    out.push({
      url,
      name: typeof name === 'string' ? name.slice(0, 200) : undefined,
    });
    if (out.length >= MAX_ATTACHMENTS) break;
  }
  return out;
}

async function POST({ request }: { request: Request }) {
  const auth = getAuth();
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) {
    return respErr('Unauthorized');
  }
  if (!fastclawConfigured()) {
    return respErr('FastClaw is not configured (FASTCLAW_API_KEY missing)');
  }

  let body: ChatRequestBody;
  try {
    body = await request.json();
  } catch {
    return respErr('Invalid request body');
  }
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  const images = sanitizeImages(body.images);
  const attachments = sanitizeAttachments(body.attachments);
  // A turn must carry text or at least one attachment.
  if (!message && images.length === 0 && attachments.length === 0) {
    return respErr('message is required');
  }
  // Each conversation has its own opaque convId (browser-generated on "new
  // chat"). We reject anything malformed before it reaches the session key.
  if (!isValidConvId(body.convId)) {
    return respErr('Invalid convId');
  }
  // The target agent, validated against the public whitelist — an end user can
  // only ever talk to an exposed agent.
  const agentId = resolveAgentId(body.agentId);
  if (!agentId) {
    return respErr('Invalid agent');
  }

  // The session key is derived SERVER-SIDE from the authenticated user id +
  // the convId, so a client can't read/write another user's thread. FastClaw
  // keeps the conversation history server-side keyed on this id — so we send
  // only the new message, not the whole transcript.
  const sessionId = sessionKey(session.user.id, body.convId);

  const upstream = await fastclawFetch('/api/chat/stream', {
    method: 'POST',
    body: JSON.stringify({
      agentId,
      sessionId,
      message,
      // Images are inlined for vision models; other files land in /workspace.
      ...(images.length ? { images } : {}),
      ...(attachments.length ? { attachments } : {}),
    }),
  });

  if (!upstream.ok || !upstream.body) {
    const detail = await upstream.text().catch(() => '');
    return respErr(
      `FastClaw upstream error (${upstream.status}): ${detail.slice(0, 500)}`
    );
  }

  // Re-emit FastClaw's private event stream as our unified ChatEvent SSE.
  const upstreamBody = upstream.body;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = upstreamBody.getReader();
      const decoder = new TextDecoder();
      const encoder = new TextEncoder();
      let buffer = '';
      let sawDone = false;
      let closed = false;
      const emit = (e: ChatEvent) => {
        if (e.kind === 'done') sawDone = true;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(e)}\n\n`));
      };

      // Heartbeat: PPT/file turns spend 10–15s inside silent tool calls
      // (soffice/pdftoppm/pip) during which FastClaw emits no tokens, so this
      // proxy would otherwise send zero bytes for that whole gap — long enough
      // for the edge to treat the connection as idle and tear it down right as
      // the final answer is about to stream (observed: "context canceled" at
      // turn end). A bare SSE comment frame keeps bytes flowing; the client's
      // readChatEventStream ignores any line that isn't `data:`, so it's inert.
      const ping = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`: ping\n\n`));
        } catch {
          // controller already closed between the guard and here — ignore.
        }
      }, 15_000);

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            for (const line of frame.split('\n')) {
              const trimmed = line.trim();
              if (!trimmed.startsWith('data:')) continue;
              const payload = trimmed.slice(5).trim();
              if (!payload || payload === '[DONE]') continue;
              let parsed: FastclawEvent;
              try {
                parsed = JSON.parse(payload) as FastclawEvent;
              } catch {
                continue;
              }
              const ev = translate(parsed);
              if (ev) emit(ev);
            }
          }
        }
        // Guarantee a terminal event even if upstream omitted `done`.
        if (!sawDone) emit({ kind: 'done' });
      } catch (err) {
        emit({
          kind: 'error',
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        closed = true;
        clearInterval(ping);
        controller.close();
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}

export const Route = createFileRoute('/api/chat')({
  server: {
    handlers: { POST },
  },
});
