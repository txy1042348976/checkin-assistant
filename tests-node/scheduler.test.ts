import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../server/config.js';
import { PROVIDERS, providerFromConfig } from '../server/providers.js';
import { Scheduler } from '../server/scheduler.js';
import { Store } from '../server/store.js';
import type { AccountRow, Credentials, RunResult } from '../server/types.js';

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!condition()) { if (Date.now() > deadline) throw new Error('Fixture condition did not finish'); await new Promise(resolve => setImmediate(resolve)); }
}

function fixture(t: test.TestContext) {
  const directory = mkdtempSync(path.join(tmpdir(), 'checkin-node-schedule-'));
  const providers = structuredClone(PROVIDERS), config = loadConfig({}, { dataDir: directory, schedulerTickMs: 100000 });
  providers.subfixture = providerFromConfig('subfixture', { name: 'Scheduler Sub2API Fixture', domain: 'https://sub.example.test', template: 'sub2api' });
  const store = new Store({ dataDir: directory, providers, timezone: config.timezone });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const add = (name: string) => store.addAccount({ name, provider: 'anyrouter', auth_mode: 'session', enabled: true, interval_hours: 6, session: name + '-private', api_user: '7' });
  return { store, config, add, providers, directory };
}

async function runCredentialUpdate(t: test.TestContext, f: ReturnType<typeof fixture>, id: number,
  update: Partial<Credentials>): Promise<{ startedWith: Credentials; scheduler: Scheduler }> {
  let startedWith: Credentials | undefined;
  const engine = {
    async run(_row: AccountRow, credentials: Credentials): Promise<RunResult> {
      startedWith = credentials;
      return { status: 'success', message: 'Synthetic verified account update', reward: 0,
        _session_update: structuredClone(update) };
    },
    async close() {},
  };
  const scheduler = new Scheduler(f.store, engine, f.config);
  t.after(() => scheduler.close());
  scheduler.start();
  assert.equal(scheduler.enqueue(id), true);
  await until(() => f.store.account(id)?.status === 'success' && !scheduler.active.size);
  assert.ok(startedWith, 'Scheduler passed the encrypted account credentials to its engine');
  return { startedWith, scheduler };
}

function assertPublicStateHides(f: ReturnType<typeof fixture>, id: number, values: string[]): void {
  const row = f.store.account(id)!;
  const publicState = JSON.stringify({ account: f.store.publicAccount(row), dashboard: f.store.dashboard(), runs: f.store.runs() });
  for (const value of values) assert.equal(publicState.includes(value), false, `public state must not expose ${value}`);
}

test('scheduler prevents duplicate starts, caps concurrency and saves real result without exposing credentials', async t => {
  const f = fixture(t), first = f.add('first'), second = f.add('second');
  const completions: ((result: RunResult) => void)[] = [];
  let active = 0, maxActive = 0;
  const engine = { async run() { active++; maxActive = Math.max(maxActive, active); const result = await new Promise<RunResult>(resolve => completions.push(resolve)); active--; return result; }, async close() {} };
  const scheduler = new Scheduler(f.store, engine, { ...f.config, maxConcurrentRuns: 1 });
  t.after(() => scheduler.close());
  scheduler.start();
  assert.equal(scheduler.enqueue(first), true); assert.equal(scheduler.enqueue(first), false); assert.equal(scheduler.enqueue(second), true);
  await until(() => completions.length === 1);
  assert.equal(f.store.runs().length, 1); assert.equal(f.store.account(second)!.status, 'queued');
  completions[0]({ status: 'success', message: '原站已确认', reward: 1, after_balance: 51, used_quota: 10, total_quota: 61 });
  await until(() => completions.length === 2);
  completions[1]({ status: 'synced', message: '仅同步余额', reward: null, after_balance: 20, used_quota: 5, total_quota: 25 });
  await until(() => !scheduler.active.size);
  assert.equal(maxActive, 1); assert.equal(f.store.runs().length, 2); assert.equal(f.store.account(first)!.balance, 51);
  assert.equal(f.store.dashboard().stats.today_reward, 1);
  assert.equal(JSON.stringify(f.store.dashboard()).includes('first-private'), false);
});

test('pending authorization blocks manual and scheduled tasks until it is finished', async t => {
  const f = fixture(t), id = f.add('authorized'); let waiting = true, calls = 0;
  const scheduler = new Scheduler(f.store, { async run() { calls++; return { status: 'synced', message: 'fixture' }; }, async close() {} }, f.config, () => waiting);
  t.after(() => scheduler.close());
  f.store.patch(id, { next_run: new Date(Date.now() - 5000).toISOString() }); scheduler.start();
  assert.equal(scheduler.enqueue(id), false); assert.equal(calls, 0); assert.equal(f.store.runs().length, 0);
  waiting = false; scheduler.tick(); await until(() => calls === 1 && !scheduler.active.size);
  assert.equal(f.store.runs().length, 1); assert.equal(f.store.runs()[0].status, 'synced');
});

test('shutdown aborts an active task and leaves unstarted queue recoverable with honest status', async t => {
  const f = fixture(t), first = f.add('active'), second = f.add('waiting'); let reject!: (error: Error) => void;
  const engine = { async run(): Promise<RunResult> { return new Promise((_resolve, fail) => { reject = fail; }); }, async close() { reject?.(new Error('fixture shutdown')); } };
  const scheduler = new Scheduler(f.store, engine, { ...f.config, maxConcurrentRuns: 1 }); scheduler.start();
  scheduler.enqueue(first); scheduler.enqueue(second); await until(() => typeof reject === 'function');
  await scheduler.close();
  assert.equal(f.store.runs().length, 1); assert.equal(f.store.runs()[0].status, 'interrupted');
  assert.equal(f.store.account(second)!.status, 'queued'); assert.equal(scheduler.enqueue(second), false);
  f.store.recoverInterrupted(); assert.equal(f.store.account(second)!.status, 'idle');
  assert.equal(f.store.account(first)!.status, 'interrupted');
});

test('task failure preserves last balance instead of inventing a successful reward', async t => {
  const f = fixture(t), id = f.add('failure');
  f.store.patch(id, { balance: 42, used_quota: 8, total_quota: 50, has_snapshot: 1 });
  const scheduler = new Scheduler(f.store, { async run() { throw new Error('fixture-sensitive-secret'); }, async close() {} }, f.config);
  t.after(() => scheduler.close()); scheduler.start(); scheduler.enqueue(id);
  await until(() => f.store.runs()[0]?.status === 'failed');
  assert.equal(f.store.account(id)!.balance, 42); assert.equal(f.store.runs()[0].reward, null);
  assert.equal(JSON.stringify(f.store.dashboard()).includes('fixture-sensitive-secret'), false);
});

test('scheduler clears a stale Cookie after a verified modern New API password login without persisting its Bearer', async t => {
  const f = fixture(t), staleSession = 'fixture-stale-newapi-session', bearer = 'fixture-newapi-access-token';
  const password = 'fixture-modern-newapi-password', email = 'fixture-modern-newapi@example.test';
  const id = f.store.addAccount({ name: 'modern New API password', provider: 'anyrouter', auth_mode: 'password', enabled: true,
    interval_hours: 6, email, password, session: staleSession, api_user: '7' });
  assert.equal(f.store.credentials(f.store.account(id)!).session, staleSession, 'fixture starts with the obsolete encrypted Cookie');

  const { startedWith } = await runCredentialUpdate(t, f, id, { session: undefined, api_user: '7' });
  assert.equal(startedWith!.email, email); assert.equal(startedWith!.password, password);
  assert.equal(startedWith!.session, staleSession);

  const row = f.store.account(id)!;
  const persisted = f.store.credentials(row);
  assert.equal(row.encrypted === '', false, 'credentials remain encrypted in the account row');
  assert.equal(persisted.email, email, 'site username remains encrypted and available');
  assert.equal(persisted.password, password, 'site password remains encrypted and available');
  assert.equal(persisted.api_user, '7', 'verified New API user ID is saved');
  assert.equal(Object.hasOwn(persisted, 'session'), false, 'obsolete Cookie session is removed from encrypted storage');
  assert.equal(Object.hasOwn(persisted, 'access_token'), false);
  assert.equal(JSON.stringify(persisted).includes(bearer), false, 'short-lived Bearer remains in the engine only');
  assert.equal(row.encrypted.includes(bearer), false, 'raw encrypted record does not contain the Bearer in plaintext');
  assertPublicStateHides(f, id, [email, password, staleSession, bearer]);
});

test('scheduler still encrypts rotated legacy Cookie credentials and user ID', async t => {
  const f = fixture(t), oldSession = 'fixture-old-cookie-session', newSession = 'fixture-new-cookie-session';
  const id = f.store.addAccount({ name: 'legacy Cookie account', provider: 'anyrouter', auth_mode: 'session', enabled: true,
    interval_hours: 6, session: oldSession, api_user: '6' });
  const { startedWith } = await runCredentialUpdate(t, f, id, { session: newSession, api_user: '7' });
  assert.equal(startedWith!.session, oldSession);

  const persisted = f.store.credentials(f.store.account(id)!);
  assert.equal(persisted.session, newSession);
  assert.equal(persisted.api_user, '7');
  assertPublicStateHides(f, id, [oldSession, newSession]);
});

test('scheduler still encrypts rotated Sub2API access and refresh tokens', async t => {
  const f = fixture(t), oldAccess = 'fixture-old-sub2api-access-token', newAccess = 'fixture-new-sub2api-access-token';
  const newRefresh = 'fixture-new-sub2api-refresh-token';
  const id = f.store.addAccount({ name: 'Sub2API account', provider: 'subfixture', auth_mode: 'session', enabled: true,
    interval_hours: 6, session: oldAccess, refresh_token: 'fixture-old-sub2api-refresh-token', api_user: '27' });
  const { startedWith } = await runCredentialUpdate(t, f, id, { session: newAccess, refresh_token: newRefresh, api_user: '27' });
  assert.equal(startedWith!.session, oldAccess);
  assert.equal(startedWith!.refresh_token, 'fixture-old-sub2api-refresh-token');

  const persisted = f.store.credentials(f.store.account(id)!);
  assert.equal(persisted.session, newAccess);
  assert.equal(persisted.refresh_token, newRefresh);
  assert.equal(persisted.api_user, '27');
  assertPublicStateHides(f, id, [oldAccess, newAccess, newRefresh, 'fixture-old-sub2api-refresh-token']);
});
