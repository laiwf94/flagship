import { effectiveRole } from '../auth/policy.js';
import type { Db } from '../db/database.js';
import type { Role } from '../db/schema.js';
import { AppError } from '../errors.js';
import { recordAudit, type Actor } from './audit.js';
import { getProject } from './projects.js';

/** A user's grant in one project, with their role everywhere for comparison. */
export interface ProjectMemberView {
  user: { id: string; email: string; name: string; role: Role; disabled: boolean };
  /** The role granted in this project. */
  role: Role;
  /** The higher of the two, which this project's routes check. */
  effectiveRole: Role;
  grantedAt: string;
  updatedAt: string;
}

/** One indexed lookup: the user's grant in the project named by key, or null. */
export async function projectRoleOf(
  db: Db,
  userId: string,
  projectKey: string,
): Promise<Role | null> {
  const row = await db
    .selectFrom('project_roles')
    .innerJoin('projects', 'projects.id', 'project_roles.project_id')
    .select('project_roles.role')
    .where('project_roles.user_id', '=', userId)
    .where('projects.key', '=', projectKey)
    .executeTakeFirst();
  return row?.role ?? null;
}

/** Every grant the user holds, by project key, for the session. */
export async function projectRolesOf(db: Db, userId: string): Promise<Record<string, Role>> {
  const rows = await db
    .selectFrom('project_roles')
    .innerJoin('projects', 'projects.id', 'project_roles.project_id')
    .select(['projects.key', 'project_roles.role'])
    .where('project_roles.user_id', '=', userId)
    .orderBy('projects.key')
    .execute();
  return Object.fromEntries(rows.map((r) => [r.key, r.role]));
}

export async function listProjectMembers(db: Db, projectKey: string): Promise<ProjectMemberView[]> {
  const project = await getProject(db, projectKey);
  const rows = await db
    .selectFrom('project_roles')
    .innerJoin('users', 'users.id', 'project_roles.user_id')
    .select([
      'users.id',
      'users.email',
      'users.name',
      'users.role as base_role',
      'users.disabled_at',
      'project_roles.role',
      'project_roles.created_at',
      'project_roles.updated_at',
    ])
    .where('project_roles.project_id', '=', project.id)
    .orderBy('users.email')
    .execute();
  return rows.map((r) => ({
    user: {
      id: r.id,
      email: r.email,
      name: r.name,
      role: r.base_role,
      disabled: r.disabled_at !== null,
    },
    role: r.role,
    effectiveRole: effectiveRole(r.base_role, r.role),
    grantedAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  }));
}

function refuseSelf(userId: string, actor: Actor & { id: string }): void {
  if (userId === actor.id) {
    throw new AppError('invalid_argument', "you can't change your own role in a project");
  }
}

/**
 * Grants or changes a user's role in a project. The user's row is locked, so
 * concurrent changes for one user apply one after the other and each audit
 * entry's `before` is what the change replaced.
 */
export async function setProjectRole(
  db: Db,
  projectKey: string,
  userId: string,
  role: Role,
  actor: Actor & { id: string },
): Promise<ProjectMemberView> {
  refuseSelf(userId, actor);
  const project = await getProject(db, projectKey);
  await db.transaction().execute(async (trx) => {
    const user = await trx
      .selectFrom('users')
      .select(['id', 'email'])
      .where('id', '=', userId)
      .forUpdate()
      .executeTakeFirst();
    if (user === undefined) throw new AppError('not_found', 'user not found');
    const before = await trx
      .selectFrom('project_roles')
      .select('role')
      .where('user_id', '=', userId)
      .where('project_id', '=', project.id)
      .executeTakeFirst();
    if (before?.role === role) return;
    await trx
      .insertInto('project_roles')
      .values({ project_id: project.id, user_id: userId, role, granted_by: actor.id })
      .onConflict((oc) =>
        oc
          .columns(['user_id', 'project_id'])
          .doUpdateSet({ role, granted_by: actor.id, updated_at: new Date() }),
      )
      .execute();
    await recordAudit(trx, {
      projectId: project.id,
      actor,
      action: 'project.role.grant',
      targetType: 'user',
      targetKey: user.email,
      before: before === undefined ? undefined : { role: before.role },
      after: { role },
    });
  });
  const member = (await listProjectMembers(db, projectKey)).find((m) => m.user.id === userId);
  if (member === undefined) throw new AppError('not_found', 'user not found');
  return member;
}

/** Takes a user's grant in a project away; their role everywhere still applies. */
export async function removeProjectRole(
  db: Db,
  projectKey: string,
  userId: string,
  actor: Actor & { id: string },
): Promise<void> {
  refuseSelf(userId, actor);
  const project = await getProject(db, projectKey);
  await db.transaction().execute(async (trx) => {
    const removed = await trx
      .deleteFrom('project_roles')
      .where('user_id', '=', userId)
      .where('project_id', '=', project.id)
      .returning('role')
      .executeTakeFirst();
    if (removed === undefined) {
      throw new AppError('not_found', 'that user has no role in this project');
    }
    const user = await trx
      .selectFrom('users')
      .select('email')
      .where('id', '=', userId)
      .executeTakeFirstOrThrow();
    await recordAudit(trx, {
      projectId: project.id,
      actor,
      action: 'project.role.revoke',
      targetType: 'user',
      targetKey: user.email,
      before: { role: removed.role },
    });
  });
}
