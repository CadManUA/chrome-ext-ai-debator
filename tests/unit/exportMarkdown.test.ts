import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { htmlToMarkdown, runToMarkdown } from '../../lib/exportMarkdown';
import type { RunState } from '../../lib/types';

const parse = (html: string) => parseHTML(`<html><body>${html}</body></html>`).document.body as unknown as Element;
const md = (html: string) => htmlToMarkdown(html, parse);

describe('htmlToMarkdown', () => {
  it('writes a formula from its source, not from the drawn letters', () => {
    const inline = '<p>a <span class="math-inline" data-math="T_i = R"><span class="katex"><span aria-hidden="true">Ti=R</span></span></span> b</p>';
    expect(md(inline)).toBe('a $T_i = R$ b');
    const katex = '<span class="katex-display"><span class="katex"><math><annotation encoding="application/x-tex">s=\\frac{L}{2}</annotation></math></span></span>';
    expect(md(katex)).toBe('$$\ns=\\frac{L}{2}\n$$');
  });

  it('keeps code, takes the language from the header and drops the button labels', () => {
    const html =
      '<div><div><span>JavaScript</span><div><button aria-label="Скопировать код"><span>content_copy</span></button></div></div>' +
      '<div><pre><code><span>const</span> a = 1;\n  b();\n</code></pre></div></div>';
    expect(md(html)).toBe('```javascript\nconst a = 1;\n  b();\n```');
  });

  it('keeps headings, lists and emphasis', () => {
    const html = '<h3>Итог</h3><ol start="2"><li><p><b>Да</b></p><ul><li><code>x</code></li></ul></li></ol>';
    expect(md(html)).toBe('#### Итог\n\n2. **Да**\n   - `x`');
  });

  it('drops the page-drawn list number and source chip, keeps spaces around bold', () => {
    const html =
      '<ol><li><div data-hide-from-message-actions=""><span>1.</span></div><p>a<b> b </b>c' +
      '<span data-hide-from-message-actions=""><button>f</button><span>Вопросы.md</span></span></p></li></ol>';
    expect(md(html)).toBe('1. a **b** c');
  });

  it('writes a table', () => {
    const html = '<table><tr><th>№</th><th>Ответ</th></tr><tr><td>1</td><td>a|b</td></tr></table>';
    expect(md(html)).toBe('| № | Ответ |\n| --- | --- |\n| 1 | a\\|b |');
  });
});

describe('runToMarkdown', () => {
  it('puts the last round first and leaves the narrator replies out', () => {
    const turn = (round: number, seatId: string, text: string) => ({ round, seatId, displayName: seatId, text, html: '' });
    const run = {
      config: { topic: 'Тема', attachments: [{ name: 'a.md', text: '' }] },
      seats: [{ seatId: 'A', displayName: 'A', role: 'participant' }, { seatId: 'N', displayName: 'N', role: 'narrator' }],
      turns: [turn(1, 'A', 'первый'), turn(1, 'N', '{json}'), turn(2, 'A', 'второй\nCONVERGED: yes — всё')],
      steers: [],
      finalSummary: { text: 'отчёт' },
    } as unknown as RunState;
    const text = runToMarkdown(run, parse);
    expect(text.indexOf('второй')).toBeLessThan(text.indexOf('первый'));
    expect(text).not.toMatch(/json|CONVERGED/);
    expect(text).toContain('Приложенные файлы: a.md.');
  });
});
