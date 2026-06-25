'use client';

// Chat-only markdown renderer. Kept separate from MarkdownContent (which the
// blog + admin editor share) so adding syntax highlighting + per-block copy
// here never changes those surfaces.
//
// Fenced code is highlighted by highlight.js and wrapped with a header bar
// (language label + Copy). Inline `code` keeps the small muted-pill style.
// Code blocks use a fixed dark theme so they read the same in light/dark mode.
import hljs from 'highlight.js/lib/common';
import MarkdownIt from 'markdown-it';

import 'highlight.js/styles/github-dark.css';

import { cn } from '@/lib/utils';

const md = new MarkdownIt({ html: false, linkify: true });

// External links open in a new tab with nofollow (mirrors MarkdownContent).
md.renderer.rules.link_open = function (tokens, idx, options, _env, renderer) {
  const token = tokens[idx];
  const href = token.attrGet('href');
  if (href && (href.startsWith('http://') || href.startsWith('https://'))) {
    token.attrSet('rel', 'nofollow noopener');
    token.attrSet('target', '_blank');
  }
  return renderer.renderToken(tokens, idx, options);
};

// Only allow a simple language token (the rest of the fence info is dropped),
// so it's safe to interpolate into a class name.
function sanitizeLang(info: string): string {
  const lang = (info || '').trim().split(/\s+/)[0] || '';
  return /^[\w-]+$/.test(lang) ? lang : '';
}

// Custom fenced-code renderer: highlight + a header bar with a Copy button.
md.renderer.rules.fence = (tokens, idx) => {
  const token = tokens[idx];
  const lang = sanitizeLang(token.info);
  const code = token.content;

  let body: string;
  if (lang && hljs.getLanguage(lang)) {
    try {
      body = hljs.highlight(code, { language: lang }).value;
    } catch {
      body = md.utils.escapeHtml(code);
    }
  } else {
    body = md.utils.escapeHtml(code);
  }
  const label = lang || 'code';

  // Flat like the FastClaw dashboard: no header bar / language label, just the
  // code sitting on the dark Shiki-style surface with a floating Copy pill that
  // fades in on hover (top-right). highlight.js github-dark paints the bg.
  return (
    `<div class="code-block group/code relative my-3">` +
    `<pre class="overflow-x-auto rounded-lg text-[13px]"><code class="hljs language-${label}">${body}</code></pre>` +
    `<button type="button" class="code-copy bg-background/80 border-border absolute top-2 right-2 rounded-md border px-1.5 py-0.5 text-xs opacity-0 backdrop-blur transition-opacity group-hover/code:opacity-100" aria-label="Copy code">Copy</button>` +
    `</div>`
  );
};

// Typography for chat markdown. Intentionally does NOT style <pre> or fenced
// <code> — highlight.js + the fence wrapper own those. Inline code only.
// Dense typography matching the FastClaw dashboard chat (13.5px body, tight
// block spacing, small headings).
const chatMarkdownStyles = cn(
  'text-[13.5px] leading-normal text-foreground/90',
  '[&_h1]:mt-2.5 [&_h1]:mb-1 [&_h1]:text-[15px] [&_h1]:font-semibold [&_h1]:text-foreground',
  '[&_h2]:mt-2.5 [&_h2]:mb-1 [&_h2]:text-[14px] [&_h2]:font-semibold [&_h2]:text-foreground',
  '[&_h3]:mt-2.5 [&_h3]:mb-1 [&_h3]:text-[13.5px] [&_h3]:font-semibold [&_h3]:text-foreground',
  '[&_p]:my-1.5',
  'first:[&_p]:mt-0',
  '[&_a]:font-medium [&_a]:text-primary [&_a]:underline-offset-2 hover:[&_a]:underline',
  '[&_ul]:my-1.5 [&_ul]:pl-4 [&_ul]:list-disc [&_ul]:space-y-1 [&_ul]:marker:text-muted-foreground',
  '[&_ol]:my-1.5 [&_ol]:pl-4 [&_ol]:list-decimal [&_ol]:space-y-1 [&_ol]:marker:text-muted-foreground',
  '[&_strong]:font-semibold [&_strong]:text-foreground',
  '[&_blockquote]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:border-primary/60 [&_blockquote]:bg-muted/20 [&_blockquote]:px-3 [&_blockquote]:py-0.5 [&_blockquote]:not-italic [&_blockquote]:text-muted-foreground',
  // Inline code only (`:not(pre) > code`) — fenced code is left to highlight.js.
  '[&_:not(pre)>code]:rounded [&_:not(pre)>code]:bg-muted [&_:not(pre)>code]:px-1 [&_:not(pre)>code]:py-0.5 [&_:not(pre)>code]:font-mono [&_:not(pre)>code]:text-[0.9em]',
  '[&_hr]:my-3 [&_hr]:border-border',
  '[&_table]:my-2 [&_table]:w-full [&_table]:border-collapse [&_th]:border [&_th]:border-border [&_th]:px-3 [&_th]:py-2 [&_th]:text-left [&_th]:font-semibold [&_td]:border [&_td]:border-border [&_td]:px-3 [&_td]:py-2'
);

export function ChatMarkdown({
  content,
  className,
}: {
  content: string;
  className?: string;
}) {
  const html = content ? md.render(content) : '';

  // Event delegation: one handler on the container survives re-renders during
  // streaming (the injected HTML is replaced every token). Reads the code text
  // straight from the rendered <pre>, so nothing extra has to be tracked.
  function handleClick(e: React.MouseEvent<HTMLDivElement>) {
    const btn = (e.target as HTMLElement).closest('.code-copy');
    if (!btn) return;
    const code = btn
      .closest('.code-block')
      ?.querySelector('pre code')?.textContent;
    if (code == null) return;
    navigator.clipboard
      .writeText(code)
      .then(() => {
        const prev = btn.textContent;
        btn.textContent = 'Copied';
        setTimeout(() => {
          btn.textContent = prev;
        }, 1500);
      })
      .catch(() => {
        // Clipboard blocked (insecure context / permissions) — ignore.
      });
  }

  return (
    <div
      className={cn(chatMarkdownStyles, className)}
      onClick={handleClick}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
