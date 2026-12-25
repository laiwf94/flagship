import type { Project, WriteRole } from './api';

/** How the signed-in user may change one environment. */
export interface WriteAccess {
  /** The least role that changes it directly. */
  writeRole: WriteRole;
  /** Below the write role: no direct writes, approvals or applies here. */
  restricted: boolean;
  /** Approvals the environment requires; 0 means unprotected. */
  required: number;
  /** Targeting, segment and restore changes go through a change request. */
  proposeOnly: boolean;
  /** Approvals a change request here needs before it can be applied. */
  approvals: number;
}

const ROLE_NAME: Record<WriteRole, string> = { editor: 'editors', admin: 'admins' };

/**
 * Reads the environment's write role and what the server said the caller may
 * do there (`canWrite`, which counts project grants). An environment the
 * listing doesn't describe reads as unrestricted, so the server stays the judge.
 */
export function writeAccessOf(project: Project, env: string | null): WriteAccess {
  const e = env === null ? undefined : project.environments.find((x) => x.key === env);
  const required = e?.requiredApprovals ?? 0;
  const restricted = e?.canWrite === false;
  return {
    writeRole: e?.writeRole ?? 'editor',
    restricted,
    required,
    proposeOnly: required > 0 || restricted,
    approvals: Math.max(1, required),
  };
}

/** "admins", for sentences about who may change an environment directly. */
export function writersOf(role: WriteRole): string {
  return ROLE_NAME[role];
}

/**
 * Why saving in this environment opens a change request, ending with what
 * the request needs. Only meaningful when `proposeOnly` is set.
 */
export function proposalReason(access: WriteAccess, envName: string, action: string): string {
  const approvals = `${access.approvals} ${access.approvals === 1 ? 'approval' : 'approvals'}`;
  if (!access.restricted) {
    return `${envName} is protected: ${action} opens a change request that needs ${approvals} before it goes live.`;
  }
  const who = writersOf(access.writeRole);
  const from = access.approvals === 1 ? `one of the ${who}` : who;
  return `Only ${who} change ${envName} directly: ${action} opens a change request that needs ${approvals} from ${from} before it goes live.`;
}
