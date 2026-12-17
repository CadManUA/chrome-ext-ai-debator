import { describe, expect, it } from 'vitest';
import { matchSeats, panelFor } from '../../lib/bridge';
import type { Preset } from '../../lib/bridgeStore';
import type { CandidateTab } from '../../lib/types';

const tab = (tabId: number, providerId: string, url: string) => ({ tabId, providerId, url }) as CandidateTab;
const seat = (displayName: string, providerId: string, url: string) =>
  ({ displayName, providerId, url, role: 'participant' as const });

describe('matchSeats', () => {
  const preset = {
    seats: [seat('A', 'gemini', 'g/1'), seat('B', 'gemini', 'g/2'), seat('C', 'qwen', 'q/1')],
  } as Preset;

  it('gives each seat its own thread first, then any free chat of the same site', () => {
    const tabs = [tab(10, 'gemini', 'g/new'), tab(11, 'gemini', 'g/1')];
    expect(matchSeats(preset, tabs).map((s) => [s.displayName, s.tabId])).toEqual([
      ['A', 11],
      ['B', 10],
    ]);
  });
});

describe('panelFor', () => {
  const advisor = seat('Gemini', 'gemini', 'g/1');

  it('seats the adviser alone for one question, and says what is missing', () => {
    const ask = panelFor({ kind: 'ask' }, { preset: null, advisor });
    expect('preset' in ask && [ask.preset.seats.length, ask.preset.config.solo]).toEqual([1, true]);
    expect(panelFor({ kind: 'ask' }, { preset: null, advisor: null })).toHaveProperty('missing');
    expect(panelFor({ kind: 'debate' }, { preset: null, advisor })).toHaveProperty('missing');
  });
});
