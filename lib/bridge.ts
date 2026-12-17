/**
 * The extension's half of the link to the local program (agent/bridge.py). An extension
 * cannot listen on a port, so it asks for work: every half minute on an alarm, and every few
 * seconds while the console is open.
 */
import { parseHTML } from 'linkedom/worker';
import { api } from './browser';
import { runToMarkdown } from './exportMarkdown';
import { isRunning, startRun } from './orchestrator';
import { getRun } from './store';
import { getBridge, ORDER, say, type BridgeSettings, type Preset } from './bridgeStore';
import type { Attachment, CandidateTab, RunConfig, RunState, Seat } from './types';

interface Order {
  id: number;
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

const parsePage = (html: string) =>
  parseHTML(`<html><body>${html}</body></html>`).document.body as unknown as Element;

function progress(run: RunState): string {
  const waiting = run.incident ? ' Ждёт решения человека в панели AI Debator.' : '';
  return `Круг ${run.round} из ${run.config?.maxRounds}.${waiting}`;
}

let polling = false;

export async function pollBridge(listTabs: () => Promise<CandidateTab[]>): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    const { enabled, token, port, preset } = await getBridge();
    if (!enabled || !token) return;
    const link = { token, port };
    const got = await api.storage.local.get(ORDER);
    const current = got[ORDER] as number | undefined;

    if (current !== undefined) {
      const run = await getRun();
      if (isRunning()) {
        await call(link, '/report', { id: current, status: 'running', note: progress(run) });
        await say(`Running a debate for the program, round ${run.round}.`);
        return;
      }
      const ok = run.status === 'done';
      await call(link, '/report', {
        id: current,
        status: ok ? 'done' : 'failed',
        note: ok ? `Кругов: ${run.round}.` : `Спор прерван (${run.status}).`,
        markdown: run.turns.length ? runToMarkdown(run, parsePage) : '',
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
    const seats = preset ? matchSeats(preset, await listTabs()) : [];
    if (!preset || seats.filter((s) => s.role === 'participant').length < 2) {
      const note = preset
        ? 'Нет открытых чатов для сохранённого состава: нужно хотя бы два участника.'
        : 'Состав участников не сохранён в панели AI Debator.';
      await call(link, '/report', { id: order.id, status: 'failed', note });
      await say('A task arrived, but the saved panel cannot be seated.');
      return;
    }
    await api.storage.local.set({ [ORDER]: order.id });
    void startRun({ ...preset.config, topic: order.topic, attachments: order.files }, seats);
    await say('Task received, debate started.');
  } catch (err) {
    await say(`No connection to the program: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    polling = false;
  }
}
