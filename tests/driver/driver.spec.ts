import { expect, test, type Page } from '@playwright/test';
import { mockProvider } from '../../lib/adapters/mock';
import type { DriveResult, ProviderAdapter } from '../../lib/types';

/**
 * Runs the real driver in real Chromium. jsdom is not an option here: `isVisible` depends on
 * getBoundingClientRect and getComputedStyle, which jsdom stubs to zeroes — it would report
 * confident, wrong answers, which is precisely the failure mode this project keeps hitting.
 */

const PROMPT = 'Explain optimistic concurrency control in detail, with examples.';

/**
 * Production waits, scaled down by roughly six.
 *
 * The mock answers in milliseconds, so at production values this suite spent almost all of
 * its five minutes asleep — and a suite nobody wants to run is a suite that stops being run.
 * Every ratio the completion logic depends on is preserved, so what is under test is
 * unchanged; only the clock is faster. Tests whose subject IS a duration set their own.
 */
const FAST = {
  quiescenceMs: 300,
  stopGoneConfirmMs: 150,
  unsignalledQuietMs: 900,
  pollMs: 60,
  settleQuietMs: [800, 2_000],
};

async function open(
  page: Page,
  query: string,
  timeouts?: Partial<Record<string, number | number[]>>,
) {
  await page.goto(`/index.html?${query}`);
  await page.addScriptTag({ url: '/dist/driver-harness.js' });
  await page.waitForFunction(() => Boolean(window.__driver));
  await page.evaluate((t) => window.__driver.setTimeouts(t), { ...FAST, ...timeouts });
}

function run(
  page: Page,
  adapter: ProviderAdapter = mockProvider,
  minChars = 120,
  requireTail?: string,
) {
  return page.evaluate(
    ([a, prompt, min, tail]) =>
      window.__driver.drive(a as ProviderAdapter, {
        providerId: 'mock',
        prompt: prompt as string,
        minChars: min as number,
        requireTail: tail as string | undefined,
      }),
    [adapter, PROMPT, minChars, requireTail] as const,
  ) as Promise<DriveResult>;
}

test('extracts a normal reply', async ({ page }) => {
  await open(page, 'mode=normal&words=120&speed=5');
  const res = await run(page);

  expect(res.ok).toBe(true);
  expect(res.extraction?.via).toBe('message');
  expect(res.extraction?.text.length).toBeGreaterThan(200);
});

test('completion survives ambient DOM churn outside the conversation', async ({ page }) => {
  // The mock ticks a clock on <body> every 300ms. A document.body-scoped observer never sees
  // the page go quiet — that regression made Gemini crawl in real use.
  await open(page, 'mode=normal&words=80&speed=5');
  const started = Date.now();
  const res = await run(page);

  expect(res.ok).toBe(true);
  expect(Date.now() - started).toBeLessThan(10_000);
});

test('extracts correctly when layout is unavailable, as in a background tab', async ({ page }) => {
  // The failure that broke every real run. Chrome skips layout for background tabs, so
  // innerText returns '' and getBoundingClientRect returns 0x0 — models replied perfectly
  // while the extension reported "held no text" and "count stayed at N".
  //
  // The headless shell does not emulate tab visibility, so rather than depend on that, this
  // reproduces the mechanism directly: layout-dependent APIs are stubbed out for the
  // conversation region only, leaving the composer usable so the run can proceed.
  await open(page, 'mode=normal&words=120&speed=5');

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { get: () => true, configurable: true });

    const inThread = (el: Element) => Boolean(el.closest?.('#thread'));

    const innerTextDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText')!;
    Object.defineProperty(HTMLElement.prototype, 'innerText', {
      configurable: true,
      get(this: HTMLElement) {
        return inThread(this) ? '' : innerTextDesc.get!.call(this);
      },
    });

    const rect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      return inThread(this)
        ? ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0 } as DOMRect)
        : rect.call(this);
    };
  });

  const res = await run(page);

  expect(res.ok).toBe(true);
  expect(res.extraction!.text.length).toBeGreaterThan(200);
  expect(res.extraction!.text).toContain('concurrency');
});

test('works when the provider virtualizes the thread', async ({ page }) => {
  // ChatGPT swaps off-screen turns for empty placeholders, so the count of rendered
  // assistant messages does not grow with the conversation. "Wait for the count to increase"
  // waited forever and reported the true-but-useless "assistant message count stayed at 3".
  // Turn identity is unaffected by what is or isn't mounted.
  await open(page, 'mode=virtualized&words=80&speed=5');

  const first = await run(page);
  expect(first.ok).toBe(true);
  expect(first.extraction!.text).toContain('Reply #1.');

  // Second turn: the first is now unmounted, so the rendered count is still one.
  const second = await run(page);
  expect(second.ok).toBe(true);
  expect(second.extraction!.text).toContain('Reply #2.');
  expect(second.extraction!.text).not.toContain('Reply #1.');
});

test('tells turns apart when they share an ancestor id and repeat identical text', async ({ page }) => {
  // Real Claude, exactly. Turns carry no id of their own, so an unbounded closest() walk
  // resolved every one of them to a page-level data-testid — making "has the newest turn
  // changed?" permanently false. And the narrator legitimately replies "READY" twice, so a
  // text fingerprint cannot separate them either. Only aria-posinset can.
  await open(page, 'mode=shared-id&words=0&speed=1');

  const first = await run(page, mockProvider, 10);
  expect(first.ok).toBe(true);

  const second = await run(page, mockProvider, 10);
  expect(second.ok).toBe(true);
  expect(second.failure).toBeUndefined();
});

test('reads the artifact when the thread holds only a summary', async ({ page }) => {
  await open(page, 'mode=artifact&words=150&speed=5');
  const res = await run(page);

  expect(res.ok).toBe(true);
  expect(res.extraction?.via).toBe('artifact');
  expect(res.extraction?.text).toContain('concurrency');
});

test('walks past an empty trailing message node', async ({ page }) => {
  await open(page, 'mode=empty-tail&words=120&speed=5');
  const res = await run(page);

  expect(res.ok).toBe(true);
  expect(res.extraction?.text.length).toBeGreaterThan(200);
});

test('rejects a truncated reply instead of reporting success', async ({ page }) => {
  // The failure mode that matters most: not an error, but a confident partial answer.
  // Re-looks are off: this stream is dead, so waiting the production 12s + 30s would only
  // make the suite slower to reach the same verdict.
  await open(page, 'mode=truncate&words=400&speed=2', { settleQuietMs: [] });
  const res = await run(page);

  expect(res.ok).toBe(false);
  expect(res.failure).toBe('implausible-response');
});

test('waits out a reasoning model that goes silent before answering', async ({ page }) => {
  // Kimi, and ChatGPT's thinking models. The turn appears at once as a short "Thinking"
  // header, then the DOM is *completely static* while the model reasons server-side. Silence
  // is our completion signal, so the driver called the turn finished and extracted the
  // header — an 86-character answer to a question the model had not begun answering.
  //
  // Shrunk from the production [12s, 30s] so the test costs seconds, not a minute.
  await open(page, 'mode=thinking&words=120&speed=3&thinkms=2500', {
    settleQuietMs: [1200, 4000],
  });
  const res = await run(page);

  expect(res.ok).toBe(true);
  expect(res.extraction!.text).toContain('concurrency');
  expect(res.extraction!.text.length).toBeGreaterThan(200);
});

test('without the settle re-look, the same page yields the thinking header', async ({ page }) => {
  // The counterpart to the test above, and the reason to trust it: with re-looks disabled
  // this page reproduces the original defect exactly. Without this, the test above could be
  // passing because the mock is too gentle rather than because the fix works.
  await open(page, 'mode=thinking&words=120&speed=3&thinkms=2500', { settleQuietMs: [] });
  const res = await run(page);

  expect(res.ok).toBe(false);
  expect(res.failure).toBe('implausible-response');
  expect(res.extraction!.text).toContain('Thinking');
});

test('uses the composer control swapping to stop, when nothing names it', async ({ page }) => {
  // The signal every one of these products already publishes: the composer's action control
  // turns from send into stop for exactly the duration of a reply. Kimi's is an unlabelled
  // icon — no aria-label, no test id, nothing containing "stop" — so no selector can name it,
  // and the driver had nothing left but DOM silence.
  //
  // This page goes silent for 7 seconds at a time mid-reply, which is well past the point
  // quiescence alone calls a reply finished. Only the button state carries it through.
  await open(page, 'mode=icon-only&words=120&gapms=1500', { settleQuietMs: [] });
  const res = await run(page, mockProvider, 120, 'CONVERGED');

  expect(res.ok).toBe(true);
  expect(res.extraction!.text).toContain('CONVERGED');
  expect(res.extraction!.text.length).toBeGreaterThan(200);
});

test('catches a long reply that stops before its closing line', async ({ page }) => {
  // The failure that ran undetected for nine rounds of a real panel. Kimi returned 968
  // believable characters that stopped mid-word — "…the missing layer is a **campaign" —
  // cleared the 120-char floor, and was committed as that round's contribution, with its
  // convergence vote silently absent. Length cannot see this; the missing closing line can.
  await open(page, 'mode=no-footer&words=300&speed=2', { settleQuietMs: [] });
  const res = await run(page, mockProvider, 120, 'CONVERGED');

  expect(res.ok).toBe(false);
  expect(res.failure).toBe('incomplete-reply');
  // The rejected text is carried so the console can show what was actually read.
  expect(res.extraction!.text.length).toBeGreaterThan(1000);
});

test('the same reply passes every length check, which is why length was not enough', async ({ page }) => {
  // Without the closing-line check this page is indistinguishable from success. It is a long,
  // fluent, entirely plausible answer. That is precisely what made the real defect invisible.
  await open(page, 'mode=no-footer&words=300&speed=2', { settleQuietMs: [] });
  const res = await run(page, mockProvider, 120);

  expect(res.ok).toBe(true);
  expect(res.extraction!.text.length).toBeGreaterThan(1000);
});

test('does not demand a closing line from a reply that was never asked for one', async ({ page }) => {
  // The narrator answers in JSON and never writes a CONVERGED line. Requiring one of every
  // seat would drop the narrator on every single run — a mistake this project has made before.
  await open(page, 'mode=normal&words=90&speed=3');
  const res = await run(page, mockProvider, 120);

  expect(res.ok).toBe(true);
});

test('rejects a reply that is just our own prompt echoed back', async ({ page }) => {
  await open(page, 'mode=echo&speed=5');
  const res = await run(page);

  expect(res.ok).toBe(false);
  expect(res.failure).toBe('prompt-echo');
});

test('completes without a stop button via the slow quiescence path', async ({ page }) => {
  await open(page, 'mode=no-stop&words=80&speed=5');
  const res = await run(page);

  expect(res.ok).toBe(true);
  expect(res.extraction?.text.length).toBeGreaterThan(150);
});

test('does not call a long mid-stream pause the end of the reply', async ({ page }) => {
  await open(page, 'mode=slow&words=60&speed=5&gapms=1500');
  const res = await run(page);

  expect(res.ok).toBe(true);
  // The tail after the 2.5s pause must be present; stopping early would truncate it.
  expect(res.extraction?.text.trim().endsWith('reason')).toBe(true);
});

test('does not hang when a stop button is left visible after the reply', async ({ page }) => {
  // A real Claude thread was observed idle with "Stop response" still in the DOM. Believing
  // it unconditionally costs the whole 300s detect timeout for that seat.
  // Shrunk hard from the production 120s. That threshold is deliberately long — at 15s it cut
  // Grok off mid-think — so the test shrinks it rather than waiting two minutes.
  await open(page, 'mode=stuck-stop&words=80&speed=5', { staleStopMs: 2500 });
  const started = Date.now();
  const res = await run(page);

  expect(res.ok).toBe(true);
  expect(res.extraction!.text.length).toBeGreaterThan(150);
  // Resolves via the stale-stop escape, nowhere near the 300s detect timeout.
  expect(Date.now() - started).toBeLessThan(10_000);
});

test('takes the control row under a reply as the end of it', async ({ page }) => {
  await open(page, 'mode=no-stop&words=60&speed=5&toolbar=yes', { unsignalledQuietMs: 60_000 });
  const res = await run(page);

  expect(res.ok).toBe(true);
  expect(res.extraction?.text).toContain('CONVERGED');
});

test('does not mistake a greyed-out send button for a busy one', async ({ page }) => {
  // Qwen: sending empties the box and adds a `disabled` class. Latched as "generating", the
  // real stop control that follows then read as "finished".
  await open(page, 'mode=greyed-send&words=60&speed=5&gapms=2500');
  const res = await run(page);

  expect(res.ok).toBe(true);
  expect(res.extraction?.text).toContain('CONVERGED');
});

test('waits for the person to pick one of two replies', async ({ page }) => {
  await open(page, 'mode=choice&words=60&speed=5');
  const pending = run(page);

  await page.waitForTimeout(3_000);
  await page.getByRole('button', { name: 'I prefer this response' }).first().click();
  const res = await pending;

  expect(res.ok).toBe(true);
  expect(res.extraction?.text).toContain('CHOSEN');
});

test('reads a reply shown in a code window, one like the previous one', async ({ page }) => {
  await open(page, 'mode=code-window');
  const first = await run(page, mockProvider, 40);
  const second = await run(page, mockProvider, 40);

  expect(first.ok).toBe(true);
  expect(second.ok).toBe(true);
  expect(second.extraction?.text.startsWith('{')).toBe(true);
  expect(second.extraction?.text).not.toBe(first.extraction?.text);
});

for (const [mode, failure] of [
  ['limit', 'rate-limited'],
  ['captcha', 'captcha'],
] as const) {
  test(`names the reason when the site shows a ${mode} instead of a reply`, async ({ page }) => {
    await open(page, `mode=${mode}`, { newMessageTimeoutMs: 1200 });
    const res = await run(page);

    expect(res.failure).toBe(failure);
  });
}

test('asks for text when the reply is a picture', async ({ page }) => {
  await open(page, 'mode=picture&words=60&speed=5');
  const res = await run(page);

  expect(res.ok).toBe(true);
  expect(res.extraction?.text).toContain('CONVERGED');
});

test('reports no-new-message when nothing ever replies', async ({ page }) => {
  await open(page, 'mode=silent', { newMessageTimeoutMs: 1200 });
  const res = await run(page);

  expect(res.ok).toBe(false);
  expect(res.failure).toBe('no-new-message');
});

test('says the adapter is wrong when no selector matches the page', async ({ page }) => {
  await open(page, 'mode=normal&words=60&speed=5', { newMessageTimeoutMs: 1200 });
  const broken: ProviderAdapter = {
    ...mockProvider,
    response: { selectors: ['.this-matches-nothing'] },
    artifact: undefined,
  };
  const res = await run(page, broken);

  expect(res.ok).toBe(false);
  expect(res.failure).toBe('no-new-message');
  expect(res.detail).toContain('no element on this page matched');
});

test('never returns a previous turn when the newest one is blank', async ({ page }) => {
  // Guards the extraction floor. Without it, a blank new turn silently resolves to the last
  // round's reply and the panel trades stale content while looking healthy.
  // Re-looks off: the blank tail never fills, so escalating silence only costs time.
  await open(page, 'mode=normal&words=100&speed=5', { settleQuietMs: [] });
  const first = await run(page);
  expect(first.ok).toBe(true);

  await page.evaluate(() => {
    const el = document.createElement('div');
    el.className = 'msg assistant';
    el.dataset.role = 'assistant';
    el.textContent = '';
    document.getElementById('thread')!.appendChild(el);
  });

  const second = await run(page, mockProvider, 100_000);
  expect(second.ok).toBe(false);
  // Replies are numbered, so "not the previous turn" is a real assertion rather than a
  // coincidence of identical mock text.
  expect(first.extraction!.text).toContain('Reply #1.');
  expect(second.extraction?.text ?? '').not.toContain('Reply #1.');
});

test('diagnostics name a pasteable selector for the composer', async ({ page }) => {
  await open(page, 'mode=normal');
  const diag = await page.evaluate(() => window.__driver.diagnose('test'));

  // suggestSelector deliberately prefers aria-label over id — labels outlive hashed ids.
  const composer = diag.candidateComposers.find((c) => c.contentEditable === 'true');
  expect(composer).toBeDefined();
  expect(composer!.suggestedSelector).toBe('div[aria-label="Message"]');
  expect(diag.candidateButtons.some((b) => b.testId === 'send-button')).toBe(true);
});
