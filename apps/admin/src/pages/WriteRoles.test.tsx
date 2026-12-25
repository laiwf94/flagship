import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { ChangeRequest, Project } from '../api';
import { proposalReason, writeAccessOf } from '../writeAccess';
import { mockApi, projects, session } from '../../test/server';
import { renderAt } from '../../test/render';

/**
 * Production is changed directly only by admins. Below that role the editor
 * proposes targeting, segment and restore changes, can't use the on and off
 * switch, schedules or rollouts there, and can't approve or apply.
 */

const P = '/api/projects/default';
const FLAG = '/p/default/production/flags/new-checkout';
const ID = '11111111-2222-4333-8444-555555555555';

type Env = Project['environments'][number];

function listing(production: Partial<Env>, development: Partial<Env> = {}) {
  return {
    projects: [
      {
        ...projects.projects[0],
        environments: [
          {
            key: 'development',
            name: 'Development',
            writeRole: 'editor',
            canWrite: true,
            ...development,
          },
          { key: 'production', name: 'Production', writeRole: 'admin', ...production },
        ],
      },
    ],
  };
}

const below = listing({ canWrite: false });
const holder = listing({ canWrite: true });

const config = {
  enabled: true,
  offVariant: 'off',
  prerequisites: [],
  rules: [],
  fallthrough: { variant: 'off' },
  updatedAt: '2030-01-01T00:00:00Z',
};

const flag = {
  key: 'new-checkout',
  name: 'New checkout',
  description: '',
  type: 'boolean',
  variants: [
    { key: 'on', value: true },
    { key: 'off', value: false },
  ],
  clientSide: false,
  salt: 'new-checkout',
  archived: false,
  version: 2,
  createdAt: '2030-01-01T00:00:00Z',
  updatedAt: '2030-01-01T00:00:00Z',
  environments: { production: { ...config, version: 5 }, development: { ...config, version: 1 } },
};

const ruleset = { environment: 'production', version: 3, flags: {}, segments: {} };

const request = (over: Partial<ChangeRequest> = {}): ChangeRequest => ({
  id: ID,
  target: 'flag',
  flag: 'new-checkout',
  segment: null,
  environment: 'production',
  title: 'Serve on when off',
  description: '',
  status: 'open',
  revision: 1,
  author: 'Alice',
  authorId: 'u2',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  finishedAt: null,
  finishedBy: null,
  baseVersion: 5,
  base: { ...config },
  proposed: { ...config, offVariant: 'on' },
  diff: [{ path: 'offVariant', op: 'changed', before: 'off', after: 'on' }],
  approvals: { required: 1, approvedBy: ['Ada'], changesRequestedBy: [] },
  live: { version: 5, stale: false, changedSinceBase: [], conflicts: [] },
  canApply: true,
  reviews: [],
  ...over,
});

function flagApi(projectList: unknown, routes: Record<string, unknown> = {}) {
  return mockApi({
    'GET /api/session': session,
    'GET /api/projects': projectList,
    [`GET ${P}/flags/new-checkout`]: flag,
    [`GET ${P}/environments/production/ruleset`]: ruleset,
    [`GET ${P}/flags/new-checkout/environments/production/schedules`]: { schedules: [] },
    [`GET ${P}/flags/new-checkout/environments/production/rollout-plans`]: { plans: [] },
    ...routes,
  });
}

describe('write access', () => {
  it('reads the write role and what the caller may do from the project listing', () => {
    const project = below.projects[0] as Project;
    expect(writeAccessOf(project, 'production')).toEqual({
      writeRole: 'admin',
      restricted: true,
      required: 0,
      proposeOnly: true,
      approvals: 1,
    });
    expect(writeAccessOf(project, 'development')).toMatchObject({
      restricted: false,
      proposeOnly: false,
    });
    // An environment the listing doesn't describe is left to the server.
    expect(writeAccessOf(project, 'staging')).toMatchObject({
      writeRole: 'editor',
      restricted: false,
      proposeOnly: false,
    });
    expect(writeAccessOf(project, null).restricted).toBe(false);
    const both = listing({ canWrite: false, requiredApprovals: 2 }).projects[0] as Project;
    expect(writeAccessOf(both, 'production')).toMatchObject({ required: 2, approvals: 2 });
  });

  it('says why a save becomes a change request and whose approval it needs', () => {
    const project = below.projects[0] as Project;
    expect(proposalReason(writeAccessOf(project, 'production'), 'Production', 'saving')).toBe(
      'Only admins change Production directly: saving opens a change request that needs 1 approval from one of the admins before it goes live.',
    );
    const both = listing({ canWrite: false, requiredApprovals: 2 }).projects[0] as Project;
    expect(proposalReason(writeAccessOf(both, 'production'), 'Production', 'saving')).toBe(
      'Only admins change Production directly: saving opens a change request that needs 2 approvals from admins before it goes live.',
    );
    const guarded = listing({ canWrite: true, requiredApprovals: 1 }).projects[0] as Project;
    expect(proposalReason(writeAccessOf(guarded, 'production'), 'Production', 'saving')).toBe(
      'Production is protected: saving opens a change request that needs 1 approval before it goes live.',
    );
  });
});

describe('targeting below the write role', () => {
  it('proposes the change, and leaves the on and off switch to admins', async () => {
    let created: ChangeRequest | undefined;
    const api = flagApi(below, {
      [`POST ${P}/flags/new-checkout/environments/production/change-requests`]: (b: unknown) => {
        created = request({ title: (b as { title: string }).title, authorId: 'u1' });
        return [201, created];
      },
      [`GET ${P}/change-requests/${ID}`]: () => created,
    });
    const { user, router } = renderAt(FLAG);
    expect(
      await screen.findByText(
        /Only admins change Production directly: saving targeting opens a change request that needs 1 approval from one of the admins/,
      ),
    ).toBeTruthy();
    expect(screen.getByText(/The on and off switch is for admins only/)).toBeTruthy();
    expect(
      screen.getByRole<HTMLButtonElement>('switch', { name: 'On in Production' }).disabled,
    ).toBe(true);

    await user.selectOptions(screen.getByLabelText('Serve when off or a prerequisite fails'), 'on');
    await user.click(screen.getByRole('button', { name: 'Review and request approval' }));
    const dialog = screen.getByRole('dialog', {
      name: 'Request approval for New checkout in Production',
    });
    await user.click(within(dialog).getByRole('button', { name: 'Open change request' }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/p/default/production/change-requests/${ID}`);
    });
    expect(api.calls.some((c) => c.method === 'PUT')).toBe(false);
    expect(api.calls.find((c) => c.method === 'POST')?.body).toMatchObject({
      offVariant: 'on',
      baseVersion: 5,
      title: 'Change targeting of New checkout',
    });
  });

  it('lets a holder of the write role save and switch directly', async () => {
    flagApi(holder);
    renderAt(FLAG);
    const toggle = await screen.findByRole<HTMLButtonElement>('switch', {
      name: 'On in Production',
    });
    expect(toggle.disabled).toBe(false);
    expect(screen.queryByText(/Only admins change Production/)).toBeNull();
  });

  it('keeps development, where the editor holds the write role, direct', async () => {
    mockApi({
      'GET /api/session': session,
      'GET /api/projects': below,
      [`GET ${P}/flags/new-checkout`]: flag,
      [`GET ${P}/environments/development/ruleset`]: { ...ruleset, environment: 'development' },
    });
    renderAt('/p/default/development/flags/new-checkout');
    const toggle = await screen.findByRole<HTMLButtonElement>('switch', {
      name: 'On in Development',
    });
    expect(toggle.disabled).toBe(false);
    expect(screen.queryByText(/Only admins change/)).toBeNull();
  });

  it('makes schedules and rollouts read-only, and says why', async () => {
    flagApi(below);
    const { user } = renderAt(`${FLAG}?tab=schedules`);
    expect(await screen.findByText('Nothing scheduled')).toBeTruthy();
    expect(
      screen.getByText(/Only admins change Production directly. Scheduled changes here are theirs/),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Schedule a change' })).toBeNull();

    await user.click(screen.getByRole('tab', { name: 'Rollout' }));
    expect(await screen.findByText('No rollout running')).toBeTruthy();
    expect(screen.getByText(/Rollouts here are theirs to make/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Start a rollout' })).toBeNull();
  });

  it('offers schedules and rollouts to a holder', async () => {
    flagApi(holder);
    const { user } = renderAt(`${FLAG}?tab=schedules`);
    expect(await screen.findByRole('button', { name: 'Schedule a change' })).toBeTruthy();
    expect(screen.queryByText(/Only admins change/)).toBeNull();
    await user.click(screen.getByRole('tab', { name: 'Rollout' }));
    expect(await screen.findByRole('button', { name: 'Start a rollout' })).toBeTruthy();
  });
});

describe('segments below the write role', () => {
  it('turns creating a segment into a change request', async () => {
    const S = `${P}/environments/production/segments`;
    const api = mockApi({
      'GET /api/session': session,
      'GET /api/projects': below,
      [`GET ${S}`]: { segments: [] },
      [`POST ${S}/staff/change-requests`]: [
        201,
        request({ id: ID, target: 'segment', flag: null, segment: 'staff' }),
      ],
      [`GET ${P}/change-requests/${ID}`]: request({ target: 'segment', flag: null }),
    });
    const { user, router } = renderAt('/p/default/production/segments');
    await user.click(await screen.findByRole('button', { name: 'Create segment' }));
    const dialog = screen.getByRole('dialog', { name: 'Create segment' });
    expect(
      within(dialog).getByText(
        'Only admins change Production directly: saving opens a change request that needs 1 approval from one of the admins before it goes live.',
      ),
    ).toBeTruthy();
    await user.type(within(dialog).getByLabelText('Name'), 'Staff');
    await user.click(within(dialog).getByRole('button', { name: 'Request approval' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/p/default/production/change-requests/${ID}`);
    });
    expect(api.calls.some((c) => c.method === 'POST' && c.path === S)).toBe(false);
    expect(api.calls.find((c) => c.method === 'POST')?.body).toMatchObject({
      baseVersion: 0,
      title: 'Create segment Staff',
    });
  });
});

describe('restoring below the write role', () => {
  const entry = {
    id: 7,
    at: '2026-11-06T09:00:00Z',
    actor: 'Ana Lima',
    action: 'flag.config.update',
    targetType: 'flag',
    targetKey: 'new-checkout',
    environment: 'production',
    reason: null,
    link: null,
    diff: [{ op: 'changed', path: 'fallthrough.variant', before: 'off', after: 'on' }],
    restorable: true,
  };
  const plan = {
    entry: 7,
    kind: 'targeting',
    target: 'new-checkout',
    environment: 'production',
    to: 'before',
    baseVersion: 9,
    current: {},
    restored: {},
    diff: [{ op: 'changed', path: 'fallthrough.variant', before: 'on', after: 'off' }],
    // The environment itself needs no approvals; the write role is what makes it a proposal.
    requiredApprovals: 0,
    unchanged: false,
  };

  it('opens a change request with a title instead of restoring', async () => {
    const api = mockApi({
      'GET /api/session': session,
      'GET /api/projects': below,
      [`GET ${P}/audit`]: { entries: [entry], next: null },
      [`GET ${P}/audit/7/restore`]: plan,
      [`POST ${P}/audit/7/restore`]: [
        201,
        { outcome: 'proposed', changeRequest: request({ title: 'Undo it' }) },
      ],
      [`GET ${P}/change-requests/${ID}`]: request({ title: 'Undo it' }),
    });
    const { user, router } = renderAt('/p/default/production/history');
    await user.click(await screen.findByRole('button', { name: /^Restore #7/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Restore #7' });
    expect(
      await within(dialog).findByText(
        'Only admins change Production directly: restoring opens a change request that needs 1 approval from one of the admins before it goes live.',
      ),
    ).toBeTruthy();
    // The title stands in for the reason.
    expect(within(dialog).queryByLabelText('Reason (optional)')).toBeNull();
    await user.type(within(dialog).getByLabelText('Title (optional)'), 'Undo it');
    await user.click(within(dialog).getByRole('button', { name: 'Open change request' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/p/default/production/change-requests/${ID}`);
    });
    expect(api.calls.find((c) => c.method === 'POST')?.body).toEqual({
      to: 'before',
      baseVersion: 9,
      title: 'Undo it',
    });
  });

  it('restores flag settings directly, since they belong to no environment', async () => {
    mockApi({
      'GET /api/session': session,
      'GET /api/projects': below,
      [`GET ${P}/audit`]: {
        entries: [{ ...entry, action: 'flag.update', environment: null }],
        next: null,
      },
      [`GET ${P}/audit/7/restore`]: { ...plan, kind: 'flag', environment: null },
    });
    const { user } = renderAt('/p/default/production/history');
    await user.click(await screen.findByRole('button', { name: /^Restore #7/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Restore #7' });
    expect(await within(dialog).findByRole('button', { name: 'Restore' })).toBeTruthy();
    expect(within(dialog).queryByText(/Only admins change/)).toBeNull();
  });
});

describe('change requests below the write role', () => {
  const CR = `${P}/change-requests/${ID}`;
  const URL = `/p/default/production/change-requests/${ID}`;

  it('lets an editor comment and ask for changes, but not approve or apply', async () => {
    mockApi({
      'GET /api/session': session,
      'GET /api/projects': below,
      [`GET ${CR}`]: request(),
      [`GET ${P}/environments/production/ruleset`]: ruleset,
    });
    renderAt(URL);
    await screen.findByRole('heading', { name: 'Serve on when off', level: 1 });
    expect(screen.queryByRole('button', { name: 'Apply change' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Request changes' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Comment' })).toBeTruthy();
    expect(
      screen.getByText(
        'Only admins change Production directly, so one of them approves and applies this.',
      ),
    ).toBeTruthy();
    expect(screen.getByText(/Only admins approve here/)).toBeTruthy();
  });

  it('offers approve and apply to a holder of the write role', async () => {
    const api = mockApi({
      'GET /api/session': session,
      'GET /api/projects': holder,
      [`GET ${CR}`]: request({
        approvals: { required: 1, approvedBy: [], changesRequestedBy: [] },
      }),
      [`GET ${P}/environments/production/ruleset`]: ruleset,
      [`POST ${CR}/reviews`]: [201, request()],
      [`POST ${CR}/apply`]: request({ status: 'applied', live: null }),
    });
    const { user } = renderAt(URL);
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Approved.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Apply change' }));
    expect(await screen.findByText('Applied to Production.')).toBeTruthy();
    expect(api.calls.filter((c) => c.method === 'POST').map((c) => c.path)).toEqual([
      `${CR}/reviews`,
      `${CR}/apply`,
    ]);
    expect(screen.queryByText(/one of them approves and applies/)).toBeNull();
  });

  it('describes the change request list by who applies', async () => {
    mockApi({
      'GET /api/session': session,
      'GET /api/projects': below,
      [`GET ${P}/change-requests`]: { changeRequests: [], next: null },
    });
    renderAt('/p/default/production/change-requests');
    expect(
      await screen.findByText(
        'Only admins change Production directly: your targeting and segment changes come here for them to approve and apply.',
      ),
    ).toBeTruthy();
  });
});

describe('the write role in Settings', () => {
  const admin = { ...session, user: { ...session.user, role: 'admin' } };

  it('lets an admin limit direct changes to admins, and shows it', async () => {
    let current = listing({ writeRole: 'editor', canWrite: true });
    const api = mockApi({
      'GET /api/session': admin,
      'GET /api/projects': () => current,
      'GET /api/users': { users: [] },
      'GET /api/tokens': { tokens: [] },
      [`GET ${P}/environments/production/api-keys`]: { keys: [] },
      [`PUT ${P}/environments/production/write-role`]: (b: unknown) => {
        current = listing({ writeRole: (b as { writeRole: 'admin' }).writeRole, canWrite: true });
        return { key: 'production', writeRole: 'admin' };
      },
    });
    const { user } = renderAt('/p/default/production/settings');
    const envs = await screen.findByRole('list', { name: 'Environments' });
    const prod = within(envs).getByText('Production').closest('li') as HTMLElement;
    expect(within(prod).queryByText('Admins change directly')).toBeNull();

    await user.click(within(prod).getByRole('button', { name: 'Change rules for Production' }));
    const dialog = screen.getByRole('dialog', { name: 'Change rules for Production' });
    const save = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Save rules' });
    expect(save.disabled).toBe(true);
    const group = within(dialog).getByRole('radiogroup', {
      name: 'Who changes Production directly',
    });
    expect(
      within(group).getByRole('radio', { name: 'Editors and admins' }).getAttribute('aria-checked'),
    ).toBe('true');
    await user.click(within(group).getByRole('radio', { name: 'Admins only' }));
    expect(within(dialog).getByText(/only admins approve and apply/)).toBeTruthy();
    await user.click(save);

    expect(await screen.findByText('Saved the change rules for Production.')).toBeTruthy();
    // Only what changed is sent.
    expect(api.calls.filter((c) => c.method === 'PUT')).toEqual([
      expect.objectContaining({
        path: `${P}/environments/production/write-role`,
        body: { writeRole: 'admin' },
      }),
    ]);
    expect(await within(envs).findByText('Admins change directly')).toBeTruthy();
  });

  it('saves the write role and the note rules together', async () => {
    const api = mockApi({
      'GET /api/session': admin,
      'GET /api/projects': listing({ canWrite: true }),
      'GET /api/users': { users: [] },
      'GET /api/tokens': { tokens: [] },
      [`GET ${P}/environments/production/api-keys`]: { keys: [] },
      [`PUT ${P}/environments/production/write-role`]: { key: 'production' },
      [`PUT ${P}/environments/production/change-notes`]: { key: 'production' },
    });
    const { user } = renderAt('/p/default/production/settings');
    await user.click(await screen.findByRole('button', { name: 'Change rules for Production' }));
    const dialog = screen.getByRole('dialog', { name: 'Change rules for Production' });
    expect(
      within(dialog).getByRole('radio', { name: 'Admins only' }).getAttribute('aria-checked'),
    ).toBe('true');
    await user.click(within(dialog).getByRole('radio', { name: 'Editors and admins' }));
    await user.click(within(dialog).getByRole('switch', { name: 'Require a reason' }));
    await user.click(within(dialog).getByRole('button', { name: 'Save rules' }));
    expect(await screen.findByText('Saved the change rules for Production.')).toBeTruthy();
    expect(api.calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([
      { writeRole: 'editor' },
      { requireReason: true, requireLink: false },
    ]);
  });
});
