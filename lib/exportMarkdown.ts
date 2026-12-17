import { stripConverged } from './prompts';
import type { RunState, Turn } from './types';

/**
 * The run as a file a person, or a local model, can read. Built from the captured page
 * markup, not from the plain text: plain text scatters a formula over a dozen lines and
 * keeps the chat's button labels inside code.
 */
export type ParseHtml = (html: string) => Element;

const browserParse: ParseHtml = (html) =>
  new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html').body;

const SKIP = new Set(['button', 'svg', 'style', 'script', 'mat-icon', 'img', 'template']);
const BLOCK = new Set(['div', 'section', 'article', 'code-block', 'response-element', 'figure']);
const COPY_BUTTON = /copy|download|копир|скач/i;

interface Context {
  language: string;
}

export function htmlToMarkdown(html: string, parse: ParseHtml = browserParse): string {
  return tidy(walkChildren(parse(html), { language: '' }));
}

function tidy(text: string): string {
  return text
    .split(/(^```[\s\S]*?^```)/m)
    .map((part) =>
      part.startsWith('```') ? part : part.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n'),
    )
    .join('')
    .trim();
}

const walkChildren = (el: Element, ctx: Context): string =>
  Array.from(el.childNodes)
    .map((node) => walk(node, ctx))
    .join('');

const block = (text: string): string => (text.trim() ? `\n\n${text.trim()}\n\n` : '');

/** Marks go around the words; the spaces next to them stay outside. */
const wrap = (text: string, mark: string): string =>
  text.trim() ? text.replace(/^(\s*)([\s\S]*?)(\s*)$/, `$1${mark}$2${mark}$3`) : text;

function formula(el: Element): string | null {
  let tex = el.getAttribute('data-math');
  const isKatex = el.classList.contains('katex') || el.classList.contains('katex-display');
  if (tex === null && isKatex) {
    tex = el.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? null;
  }
  if (tex === null) return null;
  const display = el.classList.contains('math-block') || el.classList.contains('katex-display');
  return display ? block(`$$\n${tex.trim()}\n$$`) : `$${tex.trim()}$`;
}

/** The bar above a code window: a language name and the copy and download buttons. */
function codeHeader(el: Element): string | null {
  if (el.querySelector('pre')) return null;
  const buttons = Array.from(el.querySelectorAll('button'));
  const copies = buttons.some((b) =>
    COPY_BUTTON.test(`${b.getAttribute('data-testid')} ${b.getAttribute('aria-label')}`),
  );
  if (!copies) return null;
  let label = el.textContent ?? '';
  for (const button of buttons) label = label.replace(button.textContent ?? '', '');
  label = label.trim();
  return /^[\w+#.-]{1,20}$/.test(label) ? label : null;
}

function list(el: Element, ctx: Context): string {
  const ordered = el.tagName.toLowerCase() === 'ol';
  let number = Number(el.getAttribute('start') ?? 1);
  const items = Array.from(el.children)
    .filter((child) => child.tagName.toLowerCase() === 'li')
    .map((li) => {
      const mark = ordered ? `${number++}. ` : '- ';
      const body = tidy(walkChildren(li, ctx)).replace(/\n\n/g, '\n');
      return mark + body.split('\n').join(`\n${' '.repeat(mark.length)}`);
    });
  return block(items.join('\n'));
}

function table(el: Element, ctx: Context): string {
  const rows = Array.from(el.querySelectorAll('tr')).map((tr) =>
    Array.from(tr.children).map((cell) =>
      tidy(walkChildren(cell, ctx)).replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|'),
    ),
  );
  const width = Math.max(0, ...rows.map((r) => r.length));
  if (!width) return '';
  const line = (cells: string[]) =>
    `| ${Array.from({ length: width }, (_, i) => cells[i] ?? '').join(' | ')} |`;
  const [head = [], ...body] = rows;
  return block([line(head), line(Array(width).fill('---')), ...body.map(line)].join('\n'));
}

function walk(node: Node, ctx: Context): string {
  if (node.nodeType === 3) return (node.textContent ?? '').replace(/\s+/g, ' ');
  if (node.nodeType !== 1) return '';
  const el = node as Element;
  const tag = el.tagName.toLowerCase();

  const math = formula(el);
  if (math !== null) return math;
  if (SKIP.has(tag) || el.getAttribute('aria-hidden') === 'true') return '';
  // Gemini's own list numbers and source chips: drawn by the page, not said by the model.
  if (el.hasAttribute('data-hide-from-message-actions')) return '';

  if (tag === 'pre') {
    const own = el.querySelector('code')?.getAttribute('class')?.match(/language-([\w+#-]+)/);
    const language = own?.[1] ?? ctx.language.toLowerCase();
    ctx.language = '';
    return `\n\n\`\`\`${language}\n${(el.textContent ?? '').replace(/\n+$/, '')}\n\`\`\`\n\n`;
  }
  if (tag === 'code') return el.textContent ? `\`${el.textContent}\`` : '';
  if (BLOCK.has(tag)) {
    const language = codeHeader(el);
    if (language !== null) {
      ctx.language = language;
      return '';
    }
    return `\n${walkChildren(el, ctx)}\n`;
  }
  if (tag === 'ul' || tag === 'ol') return list(el, ctx);
  if (tag === 'table') return table(el, ctx);
  if (tag === 'br') return '\n';
  if (tag === 'hr') return block('---');

  const inner = walkChildren(el, ctx);
  // Replies sit under the file's own "###" headings, so theirs start one level below.
  if (/^h[1-6]$/.test(tag)) return block(`#### ${inner.trim()}`);
  if (tag === 'p') return block(inner);
  if (tag === 'blockquote') return block(tidy(inner).replace(/^/gm, '> '));
  if (tag === 'b' || tag === 'strong') return wrap(inner, '**');
  if (tag === 'i' || tag === 'em') return wrap(inner, '*');
  return inner;
}

function reply(turn: Turn, parse: ParseHtml): string {
  const fromPage = turn.html ? htmlToMarkdown(turn.html, parse) : '';
  return stripConverged(fromPage || turn.text).trim();
}

export function runToMarkdown(run: RunState, parse: ParseHtml = browserParse): string {
  const participants = new Set(
    run.seats.filter((s) => s.role === 'participant').map((s) => s.seatId),
  );
  const turns = run.turns.filter((t) => t.round > 0 && participants.has(t.seatId));
  const last = Math.max(0, ...turns.map((t) => t.round));
  const names = run.seats.filter((s) => participants.has(s.seatId)).map((s) => s.displayName);
  const files = run.config?.attachments ?? [];

  const out = [
    '# Итог спора',
    '## Тема',
    run.config?.topic.trim() ?? '',
    `Участники: ${names.join(', ')}. Кругов: ${last}.`,
    `Приложенные файлы: ${files.map((f) => f.name).join(', ') || 'нет'}.`,
  ];
  for (const s of run.steers ?? []) out.push(`Замечание владельца после круга ${s.round}: ${s.text}`);

  const summary = run.finalSummary;
  out.push('## Отчёт ведущего');
  const fromPage = summary?.html ? htmlToMarkdown(summary.html, parse) : '';
  out.push(fromPage || summary?.text.trim() || summary?.unavailable || 'Отчёта нет.');

  const round = (n: number) =>
    turns
      .filter((t) => t.round === n)
      .flatMap((t) => [`### ${t.displayName}, круг ${n}`, reply(t, parse)]);

  if (last > 0) out.push('## Последний круг участников', ...round(last));
  if (last > 1) {
    out.push('## Предыдущие круги');
    for (let n = 1; n < last; n++) out.push(...round(n));
  }
  return `${out.filter(Boolean).join('\n\n')}\n`;
}
