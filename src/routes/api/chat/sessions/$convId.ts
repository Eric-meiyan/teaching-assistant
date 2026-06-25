import { createFileRoute } from '@tanstack/react-router';

import { getAuth } from '@/core/auth';
import {
  fastclawConfigured,
  fastclawFetch,
  isValidConvId,
  resolveAgentId,
  sessionKey,
} from '@/lib/fastclaw-server';
import { respErr, respOk } from '@/lib/resp';

// PUT/DELETE /api/chat/sessions/:convId — rename / delete a conversation
// (feature #4). The full FastClaw session key is rebuilt SERVER-SIDE from the
// authenticated user id + convId, so a client can only ever act on its own
// thread. Upstream contract (FastClaw native, see docs/fastclaw-native-api.md):
//   PUT    /api/chat/sessions/{key}   body { agentId, title } -> { ok: true }
//   DELETE /api/chat/sessions/{key}?agentId=<id>             -> { ok: true }

async function authConv(request: Request, convId: string) {
  const auth = getAuth();
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) throw new Error('Unauthorized');
  if (!isValidConvId(convId)) throw new Error('Invalid convId');
  if (!fastclawConfigured()) throw new Error('FastClaw is not configured');
  return sessionKey(session.user.id, convId);
}

async function PUT({
  request,
  params,
}: {
  request: Request;
  params: { convId: string };
}) {
  try {
    const key = await authConv(request, params.convId);
    const body = await request.json().catch(() => ({}));
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title) return respErr('title is required');
    if (title.length > 200) return respErr('title is too long');
    const agentId = resolveAgentId(body.agentId);
    if (!agentId) return respErr('Invalid agent');

    const upstream = await fastclawFetch(
      `/api/chat/sessions/${encodeURIComponent(key)}`,
      {
        method: 'PUT',
        body: JSON.stringify({ agentId, title }),
      }
    );
    if (!upstream.ok) {
      const detail = await upstream.text().catch(() => '');
      return respErr(
        `FastClaw rename error (${upstream.status}): ${detail.slice(0, 300)}`
      );
    }
    return respOk();
  } catch (error: any) {
    return respErr(error.message || 'Internal error');
  }
}

async function DELETE({
  request,
  params,
}: {
  request: Request;
  params: { convId: string };
}) {
  try {
    const key = await authConv(request, params.convId);
    const url = new URL(request.url);
    const agentId = resolveAgentId(url.searchParams.get('agentId'));
    if (!agentId) return respErr('Invalid agent');
    const query = `?agentId=${encodeURIComponent(agentId)}`;
    const upstream = await fastclawFetch(
      `/api/chat/sessions/${encodeURIComponent(key)}${query}`,
      { method: 'DELETE' }
    );
    if (!upstream.ok) {
      const detail = await upstream.text().catch(() => '');
      return respErr(
        `FastClaw delete error (${upstream.status}): ${detail.slice(0, 300)}`
      );
    }
    return respOk();
  } catch (error: any) {
    return respErr(error.message || 'Internal error');
  }
}

export const Route = createFileRoute('/api/chat/sessions/$convId')({
  server: {
    handlers: { PUT, DELETE },
  },
});
