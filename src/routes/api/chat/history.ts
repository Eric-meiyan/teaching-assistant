import { createFileRoute } from '@tanstack/react-router';

import { getAuth } from '@/core/auth';
import {
  fastclawConfigured,
  fastclawFetch,
  isValidConvId,
  resolveAgentId,
  sessionKey,
} from '@/lib/fastclaw-server';
import { respData, respErr } from '@/lib/resp';

// GET /api/chat/history?convId=<id> — replay one conversation (features #3/#4).
//
// The session key is rebuilt SERVER-SIDE from the authenticated user id + the
// opaque convId, so a client can only ever read its own thread.

type FastclawMessage = { role?: string; content?: string };

type ChatMessage = { role: 'user' | 'assistant'; content: string };

async function GET({ request }: { request: Request }) {
  const auth = getAuth();
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) {
    return respErr('Unauthorized');
  }

  const url = new URL(request.url);
  const convId = url.searchParams.get('convId');
  if (!isValidConvId(convId)) {
    return respErr('Invalid convId');
  }
  if (!fastclawConfigured()) {
    return respData({ messages: [] });
  }

  const agentId = resolveAgentId(url.searchParams.get('agentId'));
  if (!agentId) {
    return respErr('Invalid agent');
  }
  const key = sessionKey(session.user.id, convId);
  const params = new URLSearchParams({ sessionId: key, agentId });

  const upstream = await fastclawFetch(`/api/chat/history?${params}`);
  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => '');
    return respErr(
      `FastClaw history error (${upstream.status}): ${detail.slice(0, 300)}`
    );
  }

  let payload: { history?: FastclawMessage[] };
  try {
    payload = await upstream.json();
  } catch {
    return respErr('FastClaw returned a non-JSON history response');
  }

  // FastClaw's stored history interleaves `tool` role entries (tool calls /
  // results) and empty assistant placeholders that only carried tool calls.
  // For plain replay we keep just the user/assistant TEXT turns — tool steps
  // get their own rendering when features #11/#12 land. Until then, mapping a
  // `tool` row to a user bubble would show garbage on refresh.
  const messages: ChatMessage[] = [];
  for (const m of payload.history ?? []) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const content = (m.content ?? '').trim();
    if (!content) continue;
    messages.push({ role: m.role, content });
  }

  return respData({ messages });
}

export const Route = createFileRoute('/api/chat/history')({
  server: {
    handlers: { GET },
  },
});
