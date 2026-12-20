import { act, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SdkInstance, SdkInstanceList } from '../api';
import { apiError, mockApi, projects, session } from '../../test/server';
import { renderAt } from '../../test/render';
import { SDK_REFRESH_MS } from './SdkInstances';

const URL = '/p/default/production/sdks';
const LIST = 'GET /api/projects/default/environments/production/sdk-instances';
const viewer = { ...session, user: { ...session.user, role: 'viewer' } };
const recent = new Date(Date.now() - 20_000).toISOString();
const old = new Date(Date.now() - 3 * 3_600_000).toISOString();

const instance = (over: Partial<SdkInstance>): SdkInstance => ({
  id: 'instance-0001',
  sdk: 'node',
  version: '0.3.0',
  runtime: 'node 22.12.0',
  keyKind: 'server',
  connection: 'stream',
  rulesetVersion: 42,
  startedAt: old,
  firstSeenAt: old,
  lastSeenAt: recent,
  state: 'connected',
  rulesetBehind: 0,
  rulesetLagging: false,
  sdkOutdated: false,
  ...over,
});

const listing = (
  instances: SdkInstance[],
  over: Partial<SdkInstanceList> = {},
): SdkInstanceList => ({
  rulesetVersion: 42,
  staleAfterSeconds: 180,
  latestVersions: { node: '0.3.0', browser: '0.2.0' },
  summary: {
    connected: instances.filter((i) => i.state === 'connected').length,
    stale: instances.filter((i) => i.state === 'stale').length,
    rulesetLagging: instances.filter((i) => i.rulesetLagging).length,
    sdkOutdated: instances.filter((i) => i.sdkOutdated).length,
  },
  instances,
  truncated: false,
  ...over,
});

const fleet = [
  instance({ id: 'api-server-1' }),
  instance({
    id: 'browser-tab-1',
    sdk: 'browser',
    version: '0.1.0',
    runtime: 'chrome 131',
    keyKind: 'client',
    connection: 'poll',
    rulesetVersion: 40,
    rulesetBehind: 2,
    rulesetLagging: true,
    sdkOutdated: true,
  }),
  instance({ id: 'worker-stopped', state: 'stale', lastSeenAt: old }),
  instance({
    id: 'edge-isolate-1',
    sdk: 'edge',
    runtime: null,
    rulesetVersion: null,
    rulesetBehind: 42,
  }),
];

afterEach(() => {
  vi.useRealTimers();
});

describe('Connected SDKs page', () => {
  it('lists every instance with its state, ruleset and SDK version, and filters to what needs attention', async () => {
    const api = mockApi({
      'GET /api/session': viewer,
      'GET /api/projects': projects,
      [LIST]: listing(fleet),
    });
    const { user } = renderAt(URL);
    expect(await screen.findByRole('heading', { name: 'Connected SDKs' })).toBeTruthy();
    const rows = await screen.findByRole('list', { name: 'SDK instances' });
    expect(within(rows).getAllByRole('listitem')).toHaveLength(4);
    expect(api.calls.some((c) => c.path.endsWith('/sdk-instances'))).toBe(true);

    const summary = screen.getByLabelText('Summary');
    expect(within(summary).getByText('Connected').nextSibling?.textContent).toBe('3');
    expect(within(summary).getByText('Stale').nextSibling?.textContent).toBe('1');
    expect(within(summary).getByText('Lagging').nextSibling?.textContent).toBe('1');
    expect(within(summary).getByText('Outdated').nextSibling?.textContent).toBe('1');
    expect(within(summary).getByText('v42')).toBeTruthy();

    const server = within(rows).getByText('api-server-1').closest('li') as HTMLElement;
    expect(within(server).getByText('Node 0.3.0')).toBeTruthy();
    expect(within(server).getByText('node 22.12.0 · Streaming')).toBeTruthy();
    expect(within(server).getByText('v42, current')).toBeTruthy();
    expect(within(server).getByText('Server key')).toBeTruthy();
    expect(within(server).getByText('Connected')).toBeTruthy();
    expect(within(server).getByText('Seen just now')).toBeTruthy();

    const tab = within(rows).getByText('browser-tab-1').closest('li') as HTMLElement;
    expect(within(tab).getByText('Browser 0.1.0')).toBeTruthy();
    expect(within(tab).getByText('chrome 131 · Polling')).toBeTruthy();
    expect(within(tab).getByText('v40, 2 behind')).toBeTruthy();
    expect(within(tab).getByText('Client key')).toBeTruthy();
    expect(within(tab).getByText('Lagging')).toBeTruthy();
    expect(within(tab).getByText('Outdated, 0.2.0 available')).toBeTruthy();

    const stopped = within(rows).getByText('worker-stopped').closest('li') as HTMLElement;
    expect(within(stopped).getByText('Stale')).toBeTruthy();
    expect(within(stopped).getByText('Seen 3 hours ago')).toBeTruthy();

    const edge = within(rows).getByText('edge-isolate-1').closest('li') as HTMLElement;
    expect(within(edge).getByText('Edge 0.3.0')).toBeTruthy();
    expect(within(edge).getByText('Streaming')).toBeTruthy();
    expect(within(edge).getByText('No ruleset yet')).toBeTruthy();

    await user.click(screen.getByRole('radio', { name: 'Needs attention (2)' }));
    const attention = screen.getByRole('list', { name: 'SDK instances' });
    expect(
      within(attention)
        .getAllByRole('listitem')
        .map((li) => li.querySelector('.mono')?.textContent),
    ).toEqual(['browser-tab-1', 'worker-stopped']);

    await user.click(screen.getByRole('radio', { name: 'Stale (1)' }));
    expect(
      within(screen.getByRole('list', { name: 'SDK instances' })).getAllByRole('listitem'),
    ).toHaveLength(1);
  });

  it('says when nothing needs attention, and when the list was cut short', async () => {
    mockApi({
      'GET /api/session': session,
      'GET /api/projects': projects,
      [LIST]: listing([instance({ id: 'healthy-1' })], { truncated: true }),
    });
    const { user } = renderAt(URL);
    expect(await screen.findByText(/Showing the 1 most recently seen instances/)).toBeTruthy();
    await user.click(screen.getByRole('radio', { name: 'Needs attention (0)' }));
    expect(screen.getByText('Nothing here')).toBeTruthy();
    expect(screen.getByText(/connected, current and on the newest SDK/)).toBeTruthy();
    await user.click(screen.getByRole('radio', { name: 'Stale (0)' }));
    expect(screen.getByText(/sent a heartbeat recently/)).toBeTruthy();
  });

  it('explains how SDKs show up when none have reported', async () => {
    mockApi({
      'GET /api/session': session,
      'GET /api/projects': projects,
      [LIST]: listing([]),
    });
    renderAt(URL);
    expect(await screen.findByText('No SDKs have reported yet')).toBeTruthy();
    expect(screen.queryByLabelText('Summary')).toBeNull();
  });

  it('reloads on its own and on Refresh, and offers a retry when loading fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let answer: unknown = apiError(500, 'internal', 'the database is down');
    const api = mockApi({
      'GET /api/session': session,
      'GET /api/projects': projects,
      [LIST]: () => answer,
    });
    const { user } = renderAt(URL);
    expect(await screen.findByText('the database is down')).toBeTruthy();
    answer = listing([instance({ id: 'first-one' })]);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('first-one')).toBeTruthy();

    answer = listing([instance({ id: 'first-one' }), instance({ id: 'second-one' })]);
    const loads = () => api.calls.filter((c) => c.path.endsWith('/sdk-instances')).length;
    const before = loads();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SDK_REFRESH_MS);
    });
    expect(await screen.findByText('second-one')).toBeTruthy();
    expect(loads()).toBe(before + 1);

    answer = listing([instance({ id: 'third-one' })]);
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('third-one')).toBeTruthy();
    expect(screen.queryByText('second-one')).toBeNull();
  });
});
