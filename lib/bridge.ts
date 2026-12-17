/**
 * The extension's half of the link to the local program (agent/bridge.py). An extension
 * cannot listen on a port, so it asks for work: every half minute on an alarm, and every few
 * seconds while the console is open.
 */
import { parseHTML } from 'linkedom/worker';
import { api } from './browser';
import { htmlToMarkdown, runToMarkdown } from './exportMarkdown';
import { isRunning, startRun } from './orchestrator';
import { getRun } from './store';
import { getBridge, ORDER, say, type BridgeSettings, type Preset } from './bridgeStore';
import type { Attachment, CandidateTab, RunConfig, RunState, Seat } from './types';

interface Order {
  id: number;
  kind: 'debate' | 'ask';
  topic: string;
  files: Attachment[];
}

/**
 * Which open tab takes which saved seat: the same chat thread first, otherwise any unused
 * chat of the same site, so a new thread does not break the saved panel.
 */
export function matchSeats(preset: Preset, tabs: CandidateTab[]): Array<Omit<Seat, 'status'>> {
  const taken = new Set<number>();
  const chosen = preset.seats.map((seat) => {
    const tab = tabs.find((t) => t.url === seat.url && !taken.has(t.tabId));
    if (tab) taken.add(tab.tabId);
    return tab;
  });
  return preset.seats.flatMap((seat, i) => {
    let tab = chosen[i];
    if (!tab) {
      tab = tabs.find((t) => t.providerId === seat.providerId && !taken.has(t.tabId));
      if (tab) taken.add(tab.tabId);
    }
    if (!tab) return [];
    return [
      {
        seatId: `seat-${tab.tabId}`,
        tabId: tab.tabId,
        providerId: seat.providerId,
        displayName: seat.displayName,
        role: seat.role,
      },
    ];
  });
}

type Link = Pick<BridgeSettings, 'token' | 'port'>;

async function call(link: Link, path: string, body?: unknown): Promise<unknown> {
  const { token, port } = link;
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 403) throw new Error('the program refused the key');
  if (!response.ok) throw new Error(`the program answered ${response.status}`);
  return response.json();
}

/** The panel an order needs: the saved one for a debate, the adviser alone for a question. */
export function panelFor(
  order: Pick<Order, 'kind'>,
  { preset, advisor }: Pick<BridgeSettings, 'preset' | 'advisor'>,
): { preset: Preset } | { missing: string } {
  if (order.kind !== 'ask') {
    return preset ? { preset } : { missing: 'Состав участников не сохранён в панели AI Debator.' };
  }
  if (!advisor) return { missing: 'Чат-советчик не выбран в панели AI Debator.' };
  return {
    preset: {
      seats: [{ ...advisor, role: 'participant' }],
      config: {
        solo: true,
        maxRounds: 1,
        convergence: 'self-report',
        autoDrop: false,
        wordBudget: 0,
        turnMode: 'serial',
      },
    },
  };
}

const parsePage = (html: string) =>
  parseHTML(`<html><body>${html}</body></html>`).document.body as unknown as Element;

/** A question gets the reply alone; a debate gets the whole account. */
function resultOf(run: RunState): string {
  if (!run.turns.length) return '';
  if (!run.config.solo) return runToMarkdown(run, parsePage);
  const turn = run.turns[run.turns.length - 1]!;
  return (turn.html && htmlToMarkdown(turn.html, parsePage)) || turn.text;
}

function progress(run: RunState): string {
  const waiting = run.incident ? ' Ждёт решения человека в панели AI Debator.' : '';
  return `Круг ${run.round} из ${run.config?.maxRounds}.${waiting}`;
}

let polling = false;

export async function pollBridge(listTabs: () => Promise<CandidateTab[]>): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    const { enabled, token, port, preset, advisor } = await getBridge();
    if (!enabled || !token) return;
    const link = { token, port };
    const got = await api.storage.local.get(ORDER);
    const current = got[ORDER] as number | undefined;

    if (current !== undefined) {
      const run = await getRun();
      if (isRunning()) {
        await call(link, '/report', { id: current, status: 'running', note: progress(run) });
        await say(`Working on a task from the program, round ${run.round}.`);
        return;
      }
      const ok = run.status === 'done';
      await call(link, '/report', {
        id: current,
        status: ok ? 'done' : 'failed',
        note: ok ? `Кругов: ${run.round}.` : `Спор прерван (${run.status}).`,
        markdown: resultOf(run),
      });
      await api.storage.local.remove(ORDER);
      await say('Result sent to the program.');
      return;
    }

    // A debate started by hand keeps the tabs; the order waits for its turn.
    if (isRunning()) return;
    const order = (await call(link, '/next')) as Order | null;
    if (!order) {
      await say('Connected. No task.');
      return;
    }
    const panel = panelFor(order, { preset, advisor });
    const seats = 'preset' in panel ? matchSeats(panel.preset, await listTabs()) : [];
    const needed = order.kind === 'ask' ? 1 : 2;
    if (!('preset' in panel) || seats.filter((s) => s.role === 'participant').length < needed) {
      const note = 'missing' in panel ? panel.missing : 'Нужные чаты не открыты в браузере.';
      await call(link, '/report', { id: order.id, status: 'failed', note });
      await say('A task arrived, but its chats cannot be seated.');
      return;
    }
    await api.storage.local.set({ [ORDER]: order.id });
    // Reported the moment it ends, so a waiting question is not held until the next poll.
    void startRun(
      { ...panel.preset.config, topic: order.topic, attachments: order.files },
      seats,
    ).then(() => pollBridge(listTabs));
    await say('Task received, started.');
  } catch (err) {
    await say(`No connection to the program: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    polling = false;
  }
}
