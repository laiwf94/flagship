// Large segments on the server: membership files (see bigsegment.ts in
// @flagship/core) built from uploaded keys, stored once per environment under
// their SHA-256, pointed at by a segment's member_file and served to SDKs by
// that hash. The keys themselves are never stored: only their hashes.

import { createHash } from 'node:crypto';
import { BigSegmentBuilder, BigSegmentError } from '@flagship/core';
import { sql } from 'kysely';
import type { Db } from '../db/database.js';
import { AppError, notFound } from '../errors.js';
import { recordAudit } from './audit.js';
import { requireNote, requireUnprotected, validateCandidate, versionConflict } from './flags.js';
import type { Scope } from './flags.js';
import { lockEnvironments, recordChange, toSegment } from './rulesets.js';

/** A stored membership file, without its bytes. */
export interface MemberFileView {
  sha256: string;
  /** Distinct keys in the file. */
  keys: number;
  /** The file's size in bytes: 16 plus 8 per key. */
  bytes: number;
  createdAt: string;
}

/** What an upload or removal answers: the segment's new version and the file it names now. */
export interface MemberFileChange {
  segment: string;
  version: number;
  memberFile: MemberFileView | null;
}

/** How long a file no segment names is kept, for SDKs still on a ruleset that named it. */
export const UNREFERENCED_FILE_GRACE_MS = 24 * 3_600_000;

/**
 * Builds a membership file from an upload of newline-separated keys as it
 * arrives, holding 8 bytes per key and never the keys. Refuses a body over
 * `maxBytes` and the first bad line, with its number.
 */
export async function buildMemberFile(
  body: AsyncIterable<Uint8Array | string>,
  maxBytes: number,
): Promise<{ file: Uint8Array; sha256: string; keys: number }> {
  const builder = new BigSegmentBuilder();
  let read = 0;
  try {
    for await (const chunk of body) {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      read += bytes.length;
      if (read > maxBytes) {
        throw new AppError(
          'payload_too_large',
          `the upload is larger than ${maxBytes} bytes`,
          undefined,
          { connection: 'close' },
        );
      }
      builder.push(bytes);
    }
    const file = builder.finish();
    return {
      file,
      sha256: createHash('sha256').update(file).digest('hex'),
      keys: (file.length - 16) / 8,
    };
  } catch (err) {
    if (!(err instanceof BigSegmentError)) throw err;
    throw new AppError('invalid_argument', `members: ${err.message}`, {
      code: err.code,
      ...(err.line === undefined ? {} : { line: err.line }),
    });
  }
}

function fileView(r: { sha256: string; keys: number; created_at: Date }): MemberFileView {
  return {
    sha256: r.sha256,
    keys: r.keys,
    bytes: 16 + 8 * r.keys,
    createdAt: r.created_at.toISOString(),
  };
}

/** The membership file a segment names, or null. */
export async function getMemberFile(
  db: Db,
  environmentId: string,
  key: string,
): Promise<MemberFileView | null> {
  const row = await db
    .selectFrom('segments')
    .leftJoin('segment_files', (j) =>
      j
        .onRef('segment_files.environment_id', '=', 'segments.environment_id')
        .onRef('segment_files.sha256', '=', 'segments.member_file'),
    )
    .select(['segment_files.sha256', 'segment_files.keys', 'segment_files.created_at'])
    .where('segments.environment_id', '=', environmentId)
    .where('segments.key', '=', key)
    .executeTakeFirst();
  if (row === undefined) throw notFound(`segment "${key}"`);
  return row.sha256 === null || row.keys === null || row.created_at === null
    ? null
    : fileView({ sha256: row.sha256, keys: row.keys, created_at: row.created_at });
}

/** A stored file's bytes, for SDKs; undefined when the environment holds no such file. */
export async function readMemberFile(
  db: Db,
  environmentId: string,
  sha256: string,
): Promise<Buffer | undefined> {
  const row = await db
    .selectFrom('segment_files')
    .select('body')
    .where('environment_id', '=', environmentId)
    .where('sha256', '=', sha256)
    .executeTakeFirst();
  return row?.body;
}

/**
 * Points segment `key` at a membership file (stored first if the environment
 * doesn't hold it yet), or at none with `file` null. Like every segment write
 * it checks the version the caller saw, is refused in protected environments,
 * bumps the segment's version, goes to SDKs as a change and is audited.
 */
export async function setMemberFile(
  scope: Scope,
  env: { id: string; key: string },
  key: string,
  file: { file: Uint8Array; sha256: string; keys: number } | null,
  expectedVersion: number,
): Promise<MemberFileChange> {
  return scope.db.transaction().execute(async (trx) => {
    await lockEnvironments(trx, [env.id]);
    await requireUnprotected(trx, env, 'segment changes');
    await requireNote(trx, env, scope.actor.note);
    const before = await trx
      .selectFrom('segments')
      .selectAll()
      .where('environment_id', '=', env.id)
      .where('key', '=', key)
      .forUpdate()
      .executeTakeFirst();
    if (before === undefined) throw notFound(`segment "${key}"`);
    if (before.version !== expectedVersion) {
      throw versionConflict(`segment "${key}"`, before.version);
    }
    let stored: MemberFileView | null = null;
    if (file !== null) {
      await trx
        .insertInto('segment_files')
        .values({
          environment_id: env.id,
          sha256: file.sha256,
          body: Buffer.from(file.file.buffer, file.file.byteOffset, file.file.byteLength),
          keys: file.keys,
        })
        .onConflict((c) => c.columns(['environment_id', 'sha256']).doNothing())
        .execute();
      const row = await trx
        .selectFrom('segment_files')
        .select(['sha256', 'keys', 'created_at'])
        .where('environment_id', '=', env.id)
        .where('sha256', '=', file.sha256)
        .executeTakeFirstOrThrow();
      stored = fileView(row);
    }
    const next = stored?.sha256 ?? null;
    if (before.member_file === next) {
      // Nothing changes for SDKs, so the version stays.
      return { segment: key, version: before.version, memberFile: stored };
    }
    const after = await trx
      .updateTable('segments')
      .set({ member_file: next, version: before.version + 1, updated_at: new Date() })
      .where('id', '=', before.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    const asRuleset = toSegment(after);
    await validateCandidate(trx, env.id, (rs) => {
      rs.segments[key] = asRuleset;
    });
    await recordChange(trx, env.id, 'segment', key, scope.retention);
    const previous =
      before.member_file === null
        ? null
        : await trx
            .selectFrom('segment_files')
            .select(['sha256', 'keys'])
            .where('environment_id', '=', env.id)
            .where('sha256', '=', before.member_file)
            .executeTakeFirst();
    await recordAudit(trx, {
      projectId: scope.project.id,
      environmentId: env.id,
      actor: scope.actor,
      action: next === null ? 'segment.members.remove' : 'segment.members.upload',
      targetType: 'segment',
      targetKey: key,
      before: { memberFile: previous ?? null },
      after: { memberFile: stored === null ? null : { sha256: stored.sha256, keys: stored.keys } },
    });
    return { segment: key, version: after.version, memberFile: stored };
  });
}

/**
 * Deletes membership files that no segment names and that were stored, or
 * last named, more than the grace period ago. A file stays while any segment
 * names it, which the foreign key enforces too. Returns how many went.
 */
export async function pruneMemberFiles(db: Db, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - UNREFERENCED_FILE_GRACE_MS);
  const result = await db
    .deleteFrom('segment_files as f')
    .where('f.created_at', '<', cutoff)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('segments as s')
            .select(sql<number>`1`.as('one'))
            .whereRef('s.environment_id', '=', 'f.environment_id')
            .whereRef('s.member_file', '=', 'f.sha256'),
        ),
      ),
    )
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('ruleset_changes as c')
            .select(sql<number>`1`.as('one'))
            .whereRef('c.environment_id', '=', 'f.environment_id')
            .where('c.kind', '=', 'segment')
            .where('c.created_at', '>=', cutoff),
        ),
      ),
    )
    .executeTakeFirst();
  return Number(result.numDeletedRows);
}
