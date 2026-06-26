import { createFileRoute } from '@tanstack/react-router';

import { getAuth } from '@/core/auth';
import {
  fastclawConfigured,
  fastclawFetch,
  isValidConvId,
  resolveAgentId,
  sessionKey,
} from '@/lib/fastclaw-server';
import { respErr } from '@/lib/resp';

// GET /api/chat/download?convId=<id>&agentId=<id>&name=<rel>  — stream one
// workspace artifact back to the browser as an attachment.
// GET /api/chat/download?convId=<id>&agentId=<id>&all=1       — stream a zip of
// every file in the conversation.
//
// SECURITY: the full upstream path is `sessions/<sessionKey>/<name>`, where the
// session key is derived SERVER-SIDE from the authenticated user id. `name` is
// rejected if it contains a `..` segment or a leading slash, so a client can't
// traverse out of its own conversation directory into another session's files.

// Reject path-traversal and absolute escapes. Allows nested names like
// `ppt_assets/slide-01.png`, blocks `..`, `/etc/...`, and empty segments.
function isSafeRelName(name: string): boolean {
  if (!name || name.startsWith('/')) return false;
  return name
    .split('/')
    .every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

// RFC 5987 — keep ASCII filename for legacy clients, attach UTF-8 form so CJK
// names (e.g. 第1章.pdf) download with the right filename instead of mojibake.
// `disposition` is `attachment` (force download) or `inline` (render in-browser,
// used by the right-side file-preview panel).
function contentDisposition(
  filename: string,
  disposition: 'attachment' | 'inline'
): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

// Map a filename extension to a render-friendly MIME type. FastClaw's file API
// often streams artifacts as `application/octet-stream`; for inline preview an
// <img>/<iframe> needs the real type (esp. PDFs), so we infer it from the name
// when the upstream type is missing or generic. Attachment downloads don't care.
const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
  markdown: 'text/plain; charset=utf-8',
  csv: 'text/plain; charset=utf-8',
  tsv: 'text/plain; charset=utf-8',
  log: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8',
};

function inlineContentType(name: string, upstream: string | null): string {
  const i = name.lastIndexOf('.');
  const ext = i >= 0 ? name.slice(i + 1).toLowerCase() : '';
  const guessed = MIME_BY_EXT[ext];
  // Prefer a concrete guess over a generic/empty upstream type so the browser
  // renders it; otherwise keep whatever upstream said.
  if (guessed && (!upstream || upstream === 'application/octet-stream')) {
    return guessed;
  }
  return upstream || guessed || 'application/octet-stream';
}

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
    return respErr('Downloads are not available');
  }
  const agentId = resolveAgentId(url.searchParams.get('agentId'));
  if (!agentId) {
    return respErr('Invalid agent');
  }

  const key = sessionKey(session.user.id, convId);
  const all = url.searchParams.get('all') === '1';
  // `inline=1` → render in the browser (preview panel) instead of downloading.
  // Never honored for the zip (`all`) path — a zip is always an attachment.
  const inline = !all && url.searchParams.get('inline') === '1';

  let upstreamPath: string;
  let downloadName: string;
  if (all) {
    // FastClaw zips the whole session; names the archive itself.
    upstreamPath = `/api/agents/${encodeURIComponent(agentId)}/files.zip?${new URLSearchParams(
      { sessionId: key }
    )}`;
    downloadName = `${convId}.zip`;
  } else {
    const name = url.searchParams.get('name') ?? '';
    if (!isSafeRelName(name)) {
      return respErr('Invalid file');
    }
    // Build the agent-relative path and percent-encode each segment (the
    // upstream `{path...}` wildcard keeps the slashes literal).
    const rel = `sessions/${key}/${name}`;
    const encoded = rel.split('/').map(encodeURIComponent).join('/');
    upstreamPath = `/api/agents/${encodeURIComponent(agentId)}/files/${encoded}`;
    downloadName = name.split('/').pop() || name;
  }

  const upstream = await fastclawFetch(upstreamPath);
  if (!upstream.ok || !upstream.body) {
    return respErr(`Download failed (${upstream.status})`);
  }

  // Stream the bytes straight through; inline → render in-browser, else force a
  // download. Inline needs a concrete content-type (PDF/image) inferred from the
  // name when upstream is generic; downloads keep whatever upstream said.
  const headers = new Headers();
  headers.set(
    'Content-Type',
    inline
      ? inlineContentType(downloadName, upstream.headers.get('Content-Type'))
      : upstream.headers.get('Content-Type') || 'application/octet-stream'
  );
  const len = upstream.headers.get('Content-Length');
  if (len) headers.set('Content-Length', len);
  headers.set(
    'Content-Disposition',
    contentDisposition(downloadName, inline ? 'inline' : 'attachment')
  );
  // nosniff is safe for downloads; for inline we set the type explicitly above,
  // so omit it there to avoid a stale generic upstream type blocking the render.
  if (!inline) headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Cache-Control', 'private, no-store');

  return new Response(upstream.body, { status: 200, headers });
}

export const Route = createFileRoute('/api/chat/download')({
  server: {
    handlers: { GET },
  },
});
