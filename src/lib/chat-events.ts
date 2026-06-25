// Unified internal chat-event contract — the "standard language" spoken
// INSIDE our app (server proxy → browser UI).
//
// The UI ONLY ever consumes `ChatEvent`. It never sees a FastClaw field
// name. The translation from FastClaw's private wire format lives in ONE
// place: the server adapter in `src/routes/api/chat.ts` (the "translation
// wall"). To swap backends or absorb a FastClaw format change, rewrite
// only that adapter — this type and every UI component stay put.
//
// See docs/fastclaw-native-api.md for the upstream (FastClaw) side.

export type ChatEvent =
  // Assistant answer text, streamed token-by-token.
  | { kind: 'text'; delta: string }
  // A tool the agent invoked. `running` when it starts, `done` with output
  // when it finishes. Same `id` correlates the two. (Feature: tool display.)
  | {
      kind: 'tool';
      id: string;
      name: string;
      status: 'running' | 'done';
      input?: unknown;
      output?: string;
    }
  // The model's reasoning/thinking, streamed. (Feature: thinking display.)
  | { kind: 'thinking'; delta: string }
  // The turn finished cleanly.
  | { kind: 'done' }
  // Something went wrong; `message` is safe to show.
  | { kind: 'error'; message: string };

// Generic SSE reader: consumes a `data: {json}\n\n` stream where each frame
// payload is already a ChatEvent, and invokes `onEvent` for each one.
// Backend-agnostic — knows nothing about FastClaw. An optional AbortSignal
// lets callers stop reading (used later by "stop generation").
export async function readChatEventStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: ChatEvent) => void,
  signal?: AbortSignal
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // SSE frames are separated by a blank line.
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';

      for (const frame of frames) {
        for (const line of frame.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            onEvent(JSON.parse(payload) as ChatEvent);
          } catch {
            // Ignore non-JSON keep-alive lines.
          }
        }
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}
