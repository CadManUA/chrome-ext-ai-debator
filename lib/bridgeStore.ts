/** What the console and the background both keep about the link to the local program. */
import { api } from './browser';
import type { RunConfig, Seat } from './types';

export interface PresetSeat {
  url: string;
  providerId: string;
  displayName: string;
  role: Seat['role'];
}

export interface Preset {
  seats: PresetSeat[];
  config: Omit<RunConfig, 'topic' | 'attachments'>;
}

export interface BridgeSettings {
  enabled: boolean;
  token: string;
  port: number;
  preset: Preset | null;
  /** The one chat that gets single questions. */
  advisor: PresetSeat | null;
}

export interface BridgeStatus {
  at: string;
  text: string;
}

export const DEFAULT_PORT = 8790;

/** A port a program without administrator rights may listen on. */
export const validPort = (port: number): number =>
  Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_PORT;

const SETTINGS = 'bridge';
const STATUS = 'bridgeStatus';
/** The order being worked on, stored so that a restarted worker still reports it. */
export const ORDER = 'bridgeOrder';

export async function getBridge(): Promise<BridgeSettings> {
  const got = await api.storage.local.get(SETTINGS);
  return { enabled: false, token: '', port: DEFAULT_PORT, preset: null, advisor: null, ...(got[SETTINGS] as Partial<BridgeSettings>) };
}

export async function saveBridge(patch: Partial<BridgeSettings>): Promise<void> {
  await api.storage.local.set({ [SETTINGS]: { ...(await getBridge()), ...patch } });
}

export async function getBridgeStatus(): Promise<BridgeStatus | null> {
  const got = await api.storage.local.get(STATUS);
  return (got[STATUS] as BridgeStatus | undefined) ?? null;
}

export const say = (text: string) =>
  api.storage.local.set({ [STATUS]: { at: new Date().toISOString(), text } });

