import { createFileRoute } from '@tanstack/react-router';

import { getAuth } from '@/core/auth';
import { publicAgents } from '@/lib/fastclaw-server';
import { respData, respErr } from '@/lib/resp';

// GET /api/chat/agents — the agents exposed to end users (the switcher list).
//
// Returns only the server-configured whitelist (FASTCLAW_PUBLIC_AGENTS), never
// the full set of agents on the FastClaw deployment — so an end user can't
// discover or address operator-only agents.

async function GET({ request }: { request: Request }) {
  const auth = getAuth();
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) {
    return respErr('Unauthorized');
  }
  return respData({ agents: publicAgents() });
}

export const Route = createFileRoute('/api/chat/agents')({
  server: {
    handlers: { GET },
  },
});
