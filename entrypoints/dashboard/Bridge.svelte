<script lang="ts">
  import { onMount } from 'svelte';
  import { DEFAULT_PORT, getBridge, getBridgeStatus, saveBridge, validPort, type Preset, type PresetSeat } from '../../lib/bridgeStore';
  import type { CandidateTab } from '../../lib/types';

  /** `preset` is the panel on screen now, null when fewer than two are seated. */
  let { preset, tabs }: { preset: Preset | null; tabs: CandidateTab[] } = $props();

  let enabled = $state(false);
  let token = $state('');
  let port = $state(DEFAULT_PORT);
  let saved = $state<Preset | null>(null);
  let status = $state('');
  let advisor = $state<PresetSeat | null>(null);
  const advisorTab = $derived(tabs.find((t) => t.url === advisor?.url)?.url ?? '');

  async function refresh() {
    status = (await getBridgeStatus())?.text ?? '';
  }

  onMount(() => {
    void getBridge().then((b) => {
      enabled = b.enabled;
      token = b.token;
      port = b.port;
      saved = b.preset;
      advisor = b.advisor;
    });
    void refresh();
    const timer = setInterval(refresh, 3000);
    return () => clearInterval(timer);
  });

  async function chooseAdvisor(url: string) {
    const tab = tabs.find((t) => t.url === url);
    advisor = tab
      ? {
          url: tab.url,
          providerId: tab.providerId,
          displayName: tab.providerLabel,
          role: 'participant',
        }
      : null;
    await saveBridge({ advisor: advisor && { ...advisor } });
  }

  async function savePanel() {
    if (!preset) return;
    await saveBridge({ preset: $state.snapshot(preset) as Preset });
    saved = preset;
  }
</script>

<div class="bridge">
  <label class="on">
    <input type="checkbox" bind:checked={enabled} onchange={() => saveBridge({ enabled })} />
    Take tasks from the local model
  </label>
  <input
    type="password"
    placeholder="Key from .work/bridge-token.txt"
    bind:value={token}
    onchange={() => saveBridge({ token: token.trim() })}
  />
  <label class="port">
    Port
    <input
      type="number"
      min="1024"
      max="65535"
      bind:value={port}
      onchange={() => saveBridge({ port: (port = validPort(port)) })}
    />
  </label>
  <label class="port">
    One-question chat
    <select value={advisorTab} onchange={(e) => chooseAdvisor(e.currentTarget.value)}>
      <option value="">not chosen</option>
      {#each tabs as t (t.tabId)}
        <option value={t.url}>{t.providerLabel}: {t.title}</option>
      {/each}
    </select>
  </label>
  <button onclick={savePanel} disabled={!preset}>Save this panel for the model</button>
  <p>
    {saved
      ? `Saved panel: ${saved.seats.map((s) => s.displayName).join(', ')}.`
      : 'No panel saved yet.'}
    {enabled ? status : ''}
  </p>
</div>

<style>
  .bridge { display: flex; flex-direction: column; gap: 8px; margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--rule); }
  .on { display: flex; gap: 8px; align-items: center; }
  .on input { width: auto; flex: none; }
  .port { display: flex; gap: 8px; align-items: center; }
  .port input { width: 110px; }
  p { margin: 0; color: var(--ink-faint); font-size: 12px; }
</style>
