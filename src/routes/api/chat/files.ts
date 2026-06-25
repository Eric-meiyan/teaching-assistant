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

// GET /api/chat/files?convId=<id>&agentId=<id> — list the workspace artifacts
// an agent produced in this conversation, so the UI can offer downloads.
//
// The session key is rebuilt SERVER-SIDE from the authenticated user id + the
// opaque convId, and passed to FastClaw as `sessionId`. FastClaw scopes the
// listing to that session and rejects sessions the API key's caller doesn't
// own — so a client can only ever see its own conversation's files.

type FastclawFile = { path?: string; size?: number; modTime?: number };

type OutFile = { name: string; size: number; modTime: number };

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
    return respData({ files: [] });
  }

  const agentId = resolveAgentId(url.searchParams.get('agentId'));
  if (!agentId) {
    return respErr('Invalid agent');
  }

  const key = sessionKey(session.user.id, convId);
  const params = new URLSearchParams({ sessionId: key });
  const upstream = await fastclawFetch(
    `/api/agents/${encodeURIComponent(agentId)}/files?${params}`
  );
  if (!upstream.ok) {
    // A brand-new conversation with no files yet can 4xx upstream; treat any
    // failure as "no files" rather than surfacing an error in the sidebar.
    return respData({ files: [] });
  }

  let payload: { files?: FastclawFile[] };
  try {
    payload = await upstream.json();
  } catch {
    return respData({ files: [] });
  }

  // FastClaw returns agent-relative paths like `sessions/<key>/web_ppt.zip`.
  // Strip the session prefix so the UI shows a clean name; the download route
  // re-derives the same prefix server-side, so the client never needs it.
  const prefix = `sessions/${key}/`;
  const files: OutFile[] = [];
  for (const f of payload.files ?? []) {
    const path = f.path ?? '';
    const name = path.startsWith(prefix) ? path.slice(prefix.length) : path;
    if (!name) continue;
    files.push({ name, size: f.size ?? 0, modTime: f.modTime ?? 0 });
  }
  // Newest first — the final deliverable (the .zip the agent just built) lands
  // at the top, intermediate assets below.
  files.sort((a, b) => b.modTime - a.modTime);

  return respData({ files });
}

export const Route = createFileRoute('/api/chat/files')({
  server: {
    handlers: { GET },
  },
});
