import { createHash } from 'node:crypto';
import {
  RulesetDigest,
  encodeBigSegment,
  parseBigSegment,
  parseRuleset,
  type Ruleset,
} from '@flagship/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, type TestApp } from '../../test/app.js';
import { PASSWORD, signIn, userWithRole, type Client } from '../../test/session.js';
import { nativeSha256 } from '../services/rulesets.js';
import { pruneMemberFiles, UNREFERENCED_FILE_GRACE_MS } from '../services/segmentFiles.js';

let t: TestApp;
let admin: Client;
let editor: Client;
let viewer: Client;
let serverKey: string;
let clientKey: string;
let devKey: string;

const P = '/api/projects/default';
const segments = (env = 'production') => `${P}/environments/${env}/segments`;
const members = (key: string, env = 'production') => `${segments(env)}/${key}/members`;
const UPLOAD_LIMIT = 2 * 1024 * 1024;

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

function upload(key: string, version: number, body: string | Buffer, as = editor, env?: string) {
  return as.request('PUT', `${members(key, env)}?version=${version}`, body, {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}

async function createSegment(key: string, env = 'production', extra: object = {}) {
  const res = await editor.request('POST', segments(env), {
    key,
    name: key,
    included: [],
    excluded: [],
    rules: [],
    ...extra,
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json<{ version: number }>();
}

async function ruleset(key = serverKey): Promise<Ruleset> {
  const res = await t.app.server.inject({
    method: 'GET',
    url: '/sdk/v1/ruleset',
    headers: { authorization: `Bearer ${key}`, 'accept-encoding': 'identity' },
  });
  expect(res.statusCode, res.body).toBe(200);
  const parsed = parseRuleset(res.json());
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.value;
}

function fetchFile(hash: string, key = serverKey, headers: Record<string, string> = {}) {
  return t.app.server.inject({
    method: 'GET',
    url: `/sdk/v1/segment-files/${hash}`,
    headers: { authorization: `Bearer ${key}`, ...headers },
  });
}

beforeAll(async () => {
  t = await testApp({
    bootstrapAdmin: { email: 'root@example.com', password: PASSWORD },
    segmentUploadMaxBytes: UPLOAD_LIMIT,
  });
  admin = await signIn(t.app.server, 'root@example.com');
  editor = await userWithRole(t.app.server, t.db, 'editor@example.com', 'editor');
  viewer = await userWithRole(t.app.server, t.db, 'viewer@example.com', 'viewer');
  const keys = async (env: string, kind: 'server' | 'client') => {
    const res = await admin.request('POST', `${P}/environments/${env}/api-keys`, {
      kind,
      name: `${env}-${kind}`,
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<{ secret: string }>().secret;
  };
  serverKey = await keys('production', 'server');
  clientKey = await keys('production', 'client');
  devKey = await keys('development', 'server');
});

afterAll(() => t.close());

describe('segment membership files', () => {
  it('builds a file from uploaded keys, points the segment at it and serves it to SDKs', async () => {
    const { version } = await createSegment('big', 'production', {
      included: ['listed'],
      excluded: ['member-7'],
    });
    const keys = Array.from({ length: 5000 }, (_, i) => `member-${i}`);
    // CRLF line ends, a blank line and a duplicate, as a spreadsheet export might have.
    const res = await upload('big', version, `${keys.join('\r\n')}\r\n\r\nmember-1\n`);
    expect(res.statusCode, res.body).toBe(200);
    const expected = encodeBigSegment(keys);
    const hash = sha256(expected);
    const change = res.json();
    expect(change).toMatchObject({
      segment: 'big',
      version: version + 1,
      memberFile: { sha256: hash, keys: 5000, bytes: 16 + 8 * 5000 },
    });

    const view = (await viewer.request('GET', `${segments()}/big`)).json();
    expect(view).toMatchObject({ memberFile: hash, version: version + 1, included: ['listed'] });
    const got = (await viewer.request('GET', members('big'))).json();
    expect(got.memberFile).toEqual(change.memberFile);

    // SDKs see the hash in the ruleset, and its checksum covers it.
    const rs = await ruleset();
    expect(rs.segments.big).toMatchObject({ memberFile: hash, version: version + 1 });
    expect(RulesetDigest.of(rs, nativeSha256).checksum).toBe(rs.checksum);

    const file = await fetchFile(hash);
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toBe('application/octet-stream');
    expect(file.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    expect(file.headers.etag).toBe(`"${hash}"`);
    expect(sha256(file.rawPayload)).toBe(hash);
    expect(Buffer.compare(file.rawPayload, Buffer.from(expected))).toBe(0);
    const parsed = parseBigSegment(new Uint8Array(file.rawPayload));
    expect(parsed.size).toBe(5000);
    expect(parsed.has('member-4999')).toBe(true);
    expect(parsed.has('member-5000')).toBe(false);

    expect((await fetchFile(hash, serverKey, { 'if-none-match': `"${hash}"` })).statusCode).toBe(
      304,
    );
    // Browsers get values, not files; other environments hold their own files.
    expect((await fetchFile(hash, clientKey)).statusCode).toBe(403);
    expect((await fetchFile(hash, devKey)).statusCode).toBe(404);
    expect((await fetchFile('0'.repeat(64))).statusCode).toBe(404);
    expect((await fetchFile('not-a-hash')).statusCode).toBe(400);

    // The change went to SDKs as a segment patch, and is in the history.
    const changes = await t.db
      .selectFrom('ruleset_changes')
      .select(['kind', 'key', 'value'])
      .where('key', '=', 'big')
      .orderBy('version', 'desc')
      .executeTakeFirstOrThrow();
    expect(changes).toMatchObject({ kind: 'segment', value: { memberFile: hash } });
    const audit = (await viewer.request('GET', `${P}/audit?segment=big&limit=1`)).json();
    expect(audit.entries[0]).toMatchObject({
      action: 'segment.members.upload',
      before: { memberFile: null },
      after: { memberFile: { sha256: hash, keys: 5000 } },
    });
  });

  it('keeps the file through edits of the lists and rules', async () => {
    const { version } = await createSegment('kept');
    const up = await upload('kept', version, 'a\nb\nc\n');
    expect(up.statusCode, up.body).toBe(200);
    const hash = up.json().memberFile.sha256;
    const edit = await editor.request('PUT', `${segments()}/kept`, {
      version: version + 1,
      name: 'Kept',
      included: ['d'],
      excluded: [],
      rules: [],
    });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(edit.json()).toMatchObject({ memberFile: hash, version: version + 2 });
    expect((await ruleset()).segments.kept?.memberFile).toBe(hash);
  });

  it('refuses a stale version before reading the upload', async () => {
    const { version } = await createSegment('stale');
    const res = await upload('stale', version + 5, 'a\n');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details).toEqual({ currentVersion: version });
    expect((await upload('missing', 1, 'a\n')).statusCode).toBe(404);
  });

  it('reports the first bad line with its number, and stores nothing', async () => {
    const { version } = await createSegment('bad');
    const long = await upload('bad', version, `ok\n${'x'.repeat(257)}\nok2\n`);
    expect(long.statusCode).toBe(400);
    expect(long.json().error).toMatchObject({
      code: 'invalid_argument',
      details: { code: 'KEY_TOO_LONG', line: 2 },
    });
    const utf8 = await upload('bad', version, Buffer.from([0x61, 0x0a, 0xc3, 0x28, 0x0a]));
    expect(utf8.statusCode).toBe(400);
    expect(utf8.json().error.details).toEqual({ code: 'INVALID_UTF8', line: 2 });
    const tooBig = await upload('bad', version, 'k\n'.repeat(UPLOAD_LIMIT / 2 + 1));
    expect(tooBig.statusCode).toBe(413);
    expect((await viewer.request('GET', `${segments()}/bad`)).json()).toMatchObject({ version });
    expect((await viewer.request('GET', members('bad'))).json()).toEqual({ memberFile: null });
  });

  it('takes octet-stream bodies and refuses JSON ones', async () => {
    const { version } = await createSegment('types');
    const json = await editor.request('PUT', `${members('types')}?version=${version}`, {
      keys: ['a'],
    });
    expect(json.statusCode).toBe(415);
    const octets = await editor.request('PUT', `${members('types')}?version=${version}`, 'a\n', {
      headers: { 'content-type': 'application/octet-stream' },
    });
    expect(octets.statusCode, octets.body).toBe(200);
  });

  it('leaves the version alone when the same keys are uploaded again', async () => {
    const { version } = await createSegment('same');
    const first = await upload('same', version, 'x\ny\n');
    expect(first.json().version).toBe(version + 1);
    const again = await upload('same', version + 1, 'y\nx\n');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
  });

  it('removes the file from the segment, and prunes files nobody names after a day', async () => {
    const { version } = await createSegment('gone');
    const up = await upload('gone', version, 'only-here-1\nonly-here-2\n');
    const hash = up.json().memberFile.sha256;
    const del = await editor.request('DELETE', `${members('gone')}?version=${version + 1}`);
    expect(del.statusCode, del.body).toBe(200);
    expect(del.json()).toEqual({ segment: 'gone', version: version + 2, memberFile: null });
    expect((await ruleset()).segments.gone).not.toHaveProperty('memberFile');
    const audit = (await viewer.request('GET', `${P}/audit?segment=gone&limit=1`)).json();
    expect(audit.entries[0]).toMatchObject({
      action: 'segment.members.remove',
      before: { memberFile: { sha256: hash, keys: 2 } },
      after: { memberFile: null },
    });

    // An SDK still on the old ruleset can fetch it for a while.
    expect((await fetchFile(hash)).statusCode).toBe(200);
    const stored = async () =>
      (await t.db.selectFrom('segment_files').select('sha256').execute()).map((r) => r.sha256);
    await pruneMemberFiles(t.db, new Date());
    expect(await stored()).toContain(hash);
    const later = new Date(Date.now() + UNREFERENCED_FILE_GRACE_MS + 60_000);
    await pruneMemberFiles(t.db, later);
    expect(await stored()).not.toContain(hash);
    expect((await fetchFile(hash)).statusCode).toBe(404);
    // Files that segments name stay.
    const big = (await viewer.request('GET', `${segments()}/big`)).json();
    expect(await stored()).toContain(big.memberFile);
  });

  it('is for editors, and goes through change requests in protected environments', async () => {
    const { version } = await createSegment('guarded', 'development');
    expect((await upload('guarded', version, 'a\n', viewer, 'development')).statusCode).toBe(403);
    const protect = await admin.request('PUT', `${P}/environments/development/approvals`, {
      requiredApprovals: 1,
    });
    expect(protect.statusCode, protect.body).toBe(200);
    const refused = await upload('guarded', version, 'a\n', editor, 'development');
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.message).toBe(
      'development is protected: segment changes go through an approved change request',
    );
  });

  it('handles 100,000 keys in one streamed upload', async () => {
    const { version } = await createSegment('large');
    const lines = Array.from({ length: 100_000 }, (_, i) => `user-${i}`).join('\n');
    const res = await upload('large', version, lines, admin);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().memberFile).toMatchObject({ keys: 100_000, bytes: 16 + 800_000 });
    const file = await fetchFile(res.json().memberFile.sha256);
    const parsed = parseBigSegment(new Uint8Array(file.rawPayload));
    expect([parsed.has('user-0'), parsed.has('user-99999'), parsed.has('user-100000')]).toEqual([
      true,
      true,
      false,
    ]);
  });
});
