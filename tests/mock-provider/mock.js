/**
 * A fake chat provider whose misbehaviour is switchable.
 *
 * Every mode here reproduces something a real provider actually did to us during the spike
 * or during manual testing. That is the point: these failures were previously only
 * observable by accident, on someone else's servers, at their pace.
 *
 *   ?mode=normal      well-behaved
 *   ?mode=artifact    real content lands in the side panel; thread gets a summary  (Claude Cowork)
 *   ?mode=empty-tail  reply lands, then an empty trailing message node is appended  (ChatGPT canvas)
 *   ?mode=truncate    stream stops mid-sentence and the stop button vanishes        (minimized throttling)
 *   ?mode=no-stop     never shows a stop button, forcing the slow quiescence path
 *   ?mode=echo        replies with the prompt instead of an answer                  (Gemini throttled)
 *   ?mode=silent      accepts the prompt and never replies at all
 *   ?mode=slow        long mid-stream pauses, to attack false-positive completion
 *   ?mode=stuck-stop  replies in full but leaves the stop button visible forever (real Claude)
 *   ?mode=virtualized unmounts off-screen turns into empty placeholders          (real ChatGPT)
 *   ?mode=thinking    posts a short "Thinking" header, shows NO stop button, then holds the
 *                     DOM completely static before writing the real answer      (real Kimi)
 *   ?mode=no-footer   a long, believable reply that stops before its closing CONVERGED line
 *                     and never resumes                                         (real Kimi)
 *   ?mode=icon-only   no nameable stop control at all: one unlabelled icon button that swaps
 *                     between send and stop, plus long silent gaps mid-reply     (real Kimi)
 *   ?mode=greyed-send send button gets a `disabled` class, then turns into an unnamed stop
 *                     icon; one long silent gap                                   (real Qwen)
 *   ?mode=choice      two replies and a button under each; one remains once picked  (real Qwen)
 *   ?mode=code-window reply sits in an editor: line numbers first, lines out of order, no
 *                     per-turn id                                                 (real Qwen)
 *   ?mode=limit       no reply, an alert about the message limit
 *   ?mode=captcha     no reply, a large verification box
 *   ?mode=picture     answers with a picture, with text once asked for it
 *
 *   &toolbar=yes      a Copy button appears under a finished reply
 *   &words=N          length of the generated reply (default 220)
 *   &thinkms=N        length of the silent reasoning gap in `thinking` mode (default 9000)
 *   &speed=N          ms between chunks (default 20)
 *   &converge=yes|no  value of the CONVERGED footer (default no)
 */

const params = new URLSearchParams(location.search);
const mode = params.get('mode') ?? 'normal';
const words = Number(params.get('words') ?? 220);
const speed = Number(params.get('speed') ?? 20);
const converge = params.get('converge') ?? 'no';
const thinkMs = Number(params.get('thinkms') ?? 9000);
/** Silent gap between chunks in `icon-only`. Must exceed the driver's quiescence threshold. */
const gapMs = Number(params.get('gapms') ?? 7000);

const thread = document.getElementById('thread');
const composer = document.getElementById('composer');
const sendBtn = document.getElementById('send');
const stopBtn = document.getElementById('stop');
const artifact = document.getElementById('artifact');

if (mode === 'greyed-send') sendBtn.className = 'act-send';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const LOREM = [
  'concurrency', 'throughput', 'latency', 'contention', 'partition', 'quorum', 'idempotent',
  'backpressure', 'consistency', 'replication', 'invariant', 'scheduler', 'coordination',
];

/**
 * Replies carry a sequence number so successive turns are distinguishable. Without it every
 * reply is byte-identical, and "we did not return the previous turn" cannot be asserted —
 * a test claiming to check that would pass no matter what.
 */
let turnSeq = 0;

function body(prompt) {
  if (mode === 'echo') return `You said\n\n${prompt}`;
  const out = [];
  for (let i = 0; i < words; i++) out.push(LOREM[i % LOREM.length]);
  return `Reply #${++turnSeq}. Considering the question, here is the reasoning. ${out.join(' ')}.`;
}

let msgSeq = 0;

function append(cls, text) {
  const el = document.createElement('div');
  el.className = `msg ${cls}`;
  if (cls === 'assistant') el.dataset.role = 'assistant';
  // A stable per-turn id, as every real provider exposes. The driver keys turn identity off
  // this, which is what makes it immune to virtualization.
  msgSeq++;
  // 'shared-id' reproduces real Claude: turns carry no id of their own, every ancestor
  // attribute is shared page furniture, and consecutive replies can be byte-identical
  // ("READY" twice). Identity has to come from aria-posinset, and a scheme that yields the
  // same key for every turn must be detected and rejected rather than trusted.
  if (mode !== 'shared-id') el.dataset.msgId = `m${msgSeq}`;
  el.textContent = text;

  const article = document.createElement('div');
  article.setAttribute('role', 'article');
  article.setAttribute('aria-posinset', String(msgSeq));
  article.appendChild(el);
  thread.appendChild(article);

  // Real ChatGPT swaps off-screen turns for empty placeholder divs, so the number of
  // rendered assistant messages stops growing with the conversation — it stays flat or
  // drops. Counting rendered turns waits forever; identity does not.
  if (mode === 'virtualized') {
    for (const old of thread.querySelectorAll('.msg.assistant')) {
      if (old !== el) {
        old.textContent = '';
        old.classList.remove('assistant');
        old.removeAttribute('data-role');
      }
    }
  }
  return el;
}

async function stream(el, text) {
  const chunks = text.split(' ');
  for (let i = 0; i < chunks.length; i++) {
    el.textContent += (i ? ' ' : '') + chunks[i];
    // A long pause mid-stream is exactly what makes naive quiescence fire early.
    if (mode === 'slow' && i === Math.floor(chunks.length / 2)) await sleep(gapMs);
    // Cut at a fixed, small number of chunks rather than a fraction, so the result is short
    // enough to be *detectably* truncated regardless of the configured length.
    if (mode === 'truncate' && i >= 5) return false;
    await sleep(speed);
  }
  return true;
}

async function respond(prompt) {
  if (mode === 'silent') return;

  // 'thinking' hides the stop button on purpose: that is the Kimi shape exactly — a real
  // stop control exists but our adapter does not know its selector, so silence is the only
  // signal the driver has, and the model is about to be silent for a long time.
  if (!['no-stop', 'thinking', 'icon-only', 'greyed-send'].includes(mode)) stopBtn.hidden = false;
  sendBtn.disabled = true;

  // The failure that survived every length check we had: plenty of characters, cut before
  // the closing line. Nine rounds of this were committed to a real panel as genuine turns.
  const full =
    mode === 'no-footer'
      ? body(prompt)
      : `${body(prompt)}\nCONVERGED: ${converge} — mock reason`;

  if (mode === 'greyed-send') {
    sendBtn.className = 'act-send disabled';
    const msg = append('assistant', '');
    await sleep(600);
    // The stop control is a different, unnamed button.
    sendBtn.removeAttribute('data-testid');
    sendBtn.removeAttribute('aria-label');
    sendBtn.className = 'act-busy';
    msg.textContent = full.slice(0, 200);
    await sleep(gapMs);
    msg.textContent = full;
    sendBtn.setAttribute('data-testid', 'send-button');
    sendBtn.setAttribute('aria-label', 'Send message');
    sendBtn.className = 'act-send disabled';
    return;
  }

  if (mode === 'code-window') {
    const el = document.createElement('div');
    el.className = 'msg assistant';
    const margin = el.appendChild(document.createElement('div'));
    margin.className = 'margin';
    for (let n = 1; n <= 60; n++) margin.appendChild(document.createElement('div')).textContent = n;
    const lines = el.appendChild(document.createElement('div'));
    lines.className = 'view-lines';
    lines.style.cssText = 'position:relative;height:80px';
    const source = ['{', `"reply": ${++turnSeq},`, '"note": "the same opening every time"', '}'];
    for (const i of [2, 0, 3, 1]) {
      const line = lines.appendChild(document.createElement('div'));
      line.className = 'view-line';
      line.style.cssText = `position:absolute;top:${i * 20}px`;
      line.textContent = source[i].replaceAll(' ', '\u00a0');
    }
    thread.appendChild(el);
    stopBtn.hidden = true;
    sendBtn.disabled = false;
    return;
  }

  if (mode === 'limit' || mode === 'captcha') {
    const box = document.body.appendChild(document.createElement('div'));
    if (mode === 'limit') {
      box.setAttribute('role', 'alert');
      box.textContent = 'You have reached your message limit.';
    } else {
      box.className = 'captcha-box';
      box.style.cssText = 'width:300px;height:150px';
      box.textContent = 'Verify you are human';
    }
    return;
  }

  if (mode === 'picture' && !prompt.includes('plain text')) {
    const msg = append('assistant', '');
    const img = msg.appendChild(document.createElement('img'));
    img.style.cssText = 'display:block;width:320px;height:180px';
    stopBtn.hidden = true;
    sendBtn.disabled = false;
    return;
  }

  if (mode === 'choice') {
    stopBtn.hidden = true;
    const msg = append('assistant', full);
    for (const n of [1, 2]) {
      const pick = document.createElement('button');
      pick.textContent = 'I prefer this response';
      pick.addEventListener('click', () => {
        for (const b of thread.querySelectorAll('.pick')) b.remove();
        msg.textContent = `CHOSEN ${n}\n${full}`;
      });
      pick.className = 'pick';
      thread.appendChild(pick);
    }
    sendBtn.disabled = false;
    return;
  }

  if (mode === 'icon-only') {
    // Kimi's real composer: one unlabelled icon that becomes a stop square while writing.
    // Nothing about it says "stop" — no aria-label, no test id, no text — so no selector we
    // could write will ever find it. Only the fact that it *changed* is observable.
    sendBtn.removeAttribute('data-testid');
    sendBtn.removeAttribute('aria-label');
    sendBtn.className = 'act-busy';
    sendBtn.textContent = '■';

    const msg = append('assistant', '');
    // Long silent gaps mid-reply — longer than any amount of quiet we are willing to treat as
    // "finished". Quiescence alone cannot survive this; the button state can.
    for (const part of [full.slice(0, 60), full.slice(60, 200), full.slice(200)]) {
      await sleep(gapMs);
      msg.textContent += part;
    }

    sendBtn.className = 'act-send';
    sendBtn.textContent = 'Send';
    sendBtn.setAttribute('data-testid', 'send-button');
    sendBtn.setAttribute('aria-label', 'Send message');
    sendBtn.disabled = false;
    return;
  }

  if (mode === 'thinking') {
    // A reasoning model's header lands immediately and is plausible-looking but far too
    // short. Then nothing at all happens — no stream, no spinner, no mutation — until the
    // answer starts. Reading during that gap yields a confident fragment.
    const msg = append('assistant', 'Thinking…');
    await sleep(thinkMs);
    await stream(msg, `\n${full}`);
    sendBtn.disabled = false;
    return;
  }

  if (mode === 'artifact') {
    // The thread gets a summary; the answer goes somewhere the naive extractor can't see.
    const msg = append('assistant', '');
    await stream(msg, 'Done — I wrote it up in the panel.');
    artifact.classList.add('open');
    artifact.querySelector('.artifact-body').textContent = full;
  } else {
    const msg = append('assistant', '');
    const completed = await stream(msg, full);
    if (!completed) {
      // Truncation looks exactly like success from the outside. That is the danger.
      stopBtn.hidden = true;
      sendBtn.disabled = false;
      return;
    }
    if (mode === 'empty-tail') append('assistant', '');
  }

  // Observed on a real idle Claude thread: the reply is finished but "Stop response" stays
  // in the DOM. Leaving it visible here keeps the detector honest about stale UI.
  if (params.get('toolbar') === 'yes') {
    const copy = document.createElement('button');
    copy.setAttribute('aria-label', 'Copy');
    copy.textContent = 'Copy';
    thread.lastElementChild.appendChild(copy);
  }
  if (mode !== 'stuck-stop') stopBtn.hidden = true;
  sendBtn.disabled = false;
}

function submit() {
  const prompt = composer.innerText.trim();
  if (!prompt) return;
  append('user', prompt);
  composer.innerHTML = '';
  void respond(prompt);
}

sendBtn.addEventListener('click', submit);
stopBtn.addEventListener('click', () => {
  stopBtn.hidden = true;
  sendBtn.disabled = false;
});
composer.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    submit();
  }
});

// Ambient DOM churn unrelated to the conversation — a clock ticking in the corner, the kind
// of thing that made a document.body-scoped observer never see the page go quiet.
const noise = document.createElement('div');
noise.setAttribute('aria-hidden', 'true');
noise.style.cssText = 'position:fixed;bottom:2px;right:4px;color:#bbb;font-size:10px';
document.body.appendChild(noise);
setInterval(() => (noise.textContent = String(Date.now())), 300);
