import { createFileRoute } from '@tanstack/react-router';

import { getAuth } from '@/core/auth';
import {
  convIdFromKey,
  fastclawConfigured,
  fastclawFetch,
  resolveAgentId,
} from '@/lib/fastclaw-server';
import { respData, respErr } from '@/lib/resp';

// GET /api/chat/sessions — the current user's conversations (feature #1).
//
// FastClaw's /api/chat/sessions returns ALL sessions under the key owner's
// agent (every shipany user mixed together, since they share one API key). We
// filter to the authenticated user by the `u-<userId>-` chatId prefix and
// expose only an opaque convId — never the raw session key.

type FastclawSession = {
  chatId?: string;
  title?: string;
  preview?: string;
  updatedAt?: number;
  createdAt?: number;
};

type Conversation = {
  convId: string;
  title: string;
  preview: string;
  updatedAt: number;
};

async function GET({ request }: { request: Request }) {
  const auth = getAuth();
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) {
    return respErr('Unauthorized');
  }
  if (!fastclawConfigured()) {
    return respData({ conversations: [] });
  }

  // The agent whose conversations to list. Validated against the public
  // whitelist so a client can't enumerate a non-exposed agent's sessions.
  const url = new URL(request.url);
  const agentId = resolveAgentId(url.searchParams.get('agentId'));
  if (!agentId) {
    return respErr('Invalid agent');
  }
  const query = `?agentId=${encodeURIComponent(agentId)}`;
  const upstream = await fastclawFetch(`/api/chat/sessions${query}`);
  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => '');
    return respErr(
      `FastClaw sessions error (${upstream.status}): ${detail.slice(0, 300)}`
    );
  }

  let payload: { sessions?: FastclawSession[] };
  try {
    payload = await upstream.json();
  } catch {
    return respErr('FastClaw returned a non-JSON sessions response');
  }

  const userId = session.user.id;
  const conversations: Conversation[] = [];
  for (const s of payload.sessions ?? []) {
    const convId = s.chatId ? convIdFromKey(userId, s.chatId) : null;
    if (!convId) continue; // belongs to another user (or isn't ours)
    conversations.push({
      convId,
      title: s.title || s.preview || 'New chat',
      preview: s.preview || '',
      updatedAt: s.updatedAt ?? s.createdAt ?? 0,
    });
  }
  // Most recently active first.
  conversations.sort((a, b) => b.updatedAt - a.updatedAt);

  return respData({ conversations });
}

export const Route = createFileRoute('/api/chat/sessions')({
  server: {
    handlers: { GET },
  },
});
