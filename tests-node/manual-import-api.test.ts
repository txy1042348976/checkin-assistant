import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/main.js';
import { PROVIDERS } from '../server/providers.js';

const SESSION = 'isolated-manual-private-session';
const BODY = { name: '手填账号', provider: 'anyrouter', session: SESSION, api_user: '7', interval_hours: 6, request_id: 'a'.repeat(32) };

async function fixture(t: test.TestContext) {
  const observed: { method: string; path: string; cookie: string; user: string }[] = [];
  const state = { delay: 0, browserLaunches: 0, checked: false };
  t.mock.method(chromium, 'launch', async () => { state.browserLaunches++; throw new Error('API fixture must not launch Chromium'); });
  const site = createServer((request, response) => {
    const endpoint = new URL(request.url!, 'http://127.0.0.1').pathname;
    observed.push({ method: request.method!, path: endpoint, cookie: request.headers.cookie || '', user: String(request.headers['new-api-user'] || '') });
    const expired = request.headers.cookie?.includes('invalid-fixture-session');
    const checking = request.method === 'POST' && endpoint === '/api/user/checkin';
    const readingStatus = request.method === 'GET' && endpoint === '/api/user/checkin';
    const status = expired ? 401 : checking || readingStatus || request.method === 'GET' && endpoint === '/api/user/self' ? 200 : 404;
    if (checking && status === 200) state.checked = true;
    setTimeout(() => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(status === 200 ? readingStatus ? { success: true, data: { stats: { checked_in_today: state.checked } } }
        : { success: true, data: { id: 7, username: 'fixture', quota: state.checked ? 26_000_000 : 25_000_000, used_quota: 0 } }
        : { success: false, message: 'fixture-rejected' }));
    }, state.delay);
  });
  await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve));
  const siteAddress = site.address(); assert.ok(siteAddress && typeof siteAddress !== 'string');
  const directory = mkdtempSync(path.join(tmpdir(), 'checkin-manual-import-api-')); mkdirSync(path.join(directory, 'data'));
  const providers = structuredClone(PROVIDERS); providers.anyrouter.domain = `http://127.0.0.1:${siteAddress.port}`;
  const runtime = await createApp({ providers, startScheduler: false,
    config: loadConfig({}, { dataDir: path.join(directory, 'data'), adminPassword: 'Fixture-Secure-2026!', lowMemory: true, testMode: true }) });
  const server = createServer(runtime.app); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string'); const origin = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    server.closeAllConnections(); site.closeAllConnections();
    await Promise.all([new Promise<void>(resolve => server.close(() => resolve())), new Promise<void>(resolve => site.close(() => resolve()))]);
    await runtime.close(); rmSync(directory, { recursive: true, force: true });
  });
  const login = await fetch(origin + '/api/auth/login', { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'Fixture-Secure-2026!' }) });
  assert.equal(login.status, 200); const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  const csrf = String((await fetch(origin + '/api/bootstrap', { headers: { cookie } }).then(response => response.json())).csrf_token);
  const post = async (body: unknown, headers: Record<string, string> = {}, route = '/api/accounts/import') => {
    const response = await fetch(origin + route, { method: 'POST', headers: { cookie, origin, 'x-csrf-token': csrf, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    return { status: response.status, data: await response.json() };
  };
  return { runtime, origin, observed, state, cookie, csrf, post };
}

test('manual import authenticates and checks CSRF/origin before any site verification or save', async t => {
  const f = await fixture(t);
  assert.equal((await f.post(BODY, { cookie: '' })).status, 401);
  assert.equal((await f.post(BODY, { 'x-csrf-token': '' })).status, 403);
  assert.equal((await f.post(BODY, { origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await f.post(BODY, { 'content-type': 'text/plain' })).status, 403);
  assert.deepEqual(f.observed, []); assert.equal(f.runtime.store.accounts().length, 0); assert.equal(f.state.browserLaunches, 0);
});

test('manual import saves encrypted credentials locally with unknown money and replays a successful request id', async t => {
  const f = await fixture(t), created = await f.post(BODY);
  assert.equal(created.status, 201); assert.equal(created.data.status, 'success');
  const id = created.data.account_id; assert.ok(Number.isSafeInteger(id)); assert.equal(created.data.connection, undefined);
  assert.deepEqual(f.observed, []); assert.equal(f.state.browserLaunches, 0);
  const account = f.runtime.store.account(id)!;
  assert.equal(account.balance, null); assert.equal(account.used_quota, null); assert.equal(account.total_quota, null); assert.equal(account.has_snapshot, 0);
  assert.match(account.last_message, /手动|手工|已保存/); assert.doesNotMatch(account.last_message, /身份已确认|已校验并保存/);
  assert.doesNotMatch(created.data.message, /身份已确认|已校验并保存/);
  assert.equal(f.runtime.store.credentials(account).session, SESSION); assert.equal(account.encrypted.includes(SESSION), false);
  const repeated = await f.post(BODY); assert.equal(repeated.status, 201); assert.equal(repeated.data.account_id, id);
  assert.equal(f.observed.length, 0); assert.equal(f.runtime.store.accounts().length, 1); assert.equal(f.runtime.store.runs().length, 0);
  const changed = await f.post({ ...BODY, session: 'another-valid-isolated-session' }); assert.equal(changed.status, 409);
  assert.equal(f.observed.length, 0); assert.equal(f.runtime.store.accounts().length, 1);
  const bootstrap = await fetch(f.origin + '/api/bootstrap', { headers: { cookie: f.cookie } }).then(response => response.json());
  assert.equal(bootstrap.authorization, null); assert.equal(JSON.stringify(bootstrap).includes(SESSION), false);
});

test('manual import rejects unsupported fields and invalid request identity, provider, range and credentials before site access', async t => {
  const f = await fixture(t);
  const { request_id: _requestId, ...missingRequestId } = BODY;
  for (const body of [missingRequestId, { ...BODY, request_id: 'A'.repeat(32) }, { ...BODY, request_id: 'a'.repeat(31) },
    { ...BODY, name: '' }, { ...BODY, name: 'x'.repeat(41) }, { ...BODY, provider: 'missing' },
    { ...BODY, interval_hours: 0 }, { ...BODY, interval_hours: 169 }, { ...BODY, interval_hours: '6' },
    { ...BODY, account_id: 0 }, { ...BODY, account_id: true }, { ...BODY, proxy: 'direct' },
    { ...BODY, oauth_cookies: [] }, { ...BODY, site_cookies: [] }, { ...BODY, auth_mode: 'session' },
    { ...BODY, session: 'bad\nheader' }, { ...BODY, api_user: '0' }]) {
    assert.equal((await f.post(body)).status, 422);
  }
  assert.deepEqual(f.observed, []); assert.equal(f.runtime.store.accounts().length, 0); assert.equal(f.runtime.store.runs().length, 0);
});

test('manual update preserves an omitted proxy and rejects replacing an existing account with a different identity', async t => {
  const f = await fixture(t);
  const id = f.runtime.store.addAccount({ name: 'old', provider: 'anyrouter', auth_mode: 'session', enabled: false, interval_hours: 6,
    session: 'original-fixture-session', api_user: '7', proxy: { mode: 'direct' } });
  f.runtime.store.patch(id, { balance: 42, used_quota: 8, total_quota: 50, has_snapshot: 1 });
  const invalid = await f.post({ ...BODY, account_id: id, api_user: '8', request_id: 'b'.repeat(32) });
  assert.equal(invalid.status, 422); assert.deepEqual(f.observed, []);
  assert.equal(f.runtime.store.credentials(f.runtime.store.account(id)!).session, 'original-fixture-session');
  const updated = await f.post({ ...BODY, account_id: id, interval_hours: 12, request_id: 'c'.repeat(32) });
  assert.equal(updated.status, 200); assert.equal(updated.data.account_id, id); assert.equal(f.runtime.store.accounts().length, 1);
  const row = f.runtime.store.account(id)!; assert.equal(row.interval_hours, 12);
  assert.equal(row.balance, 42); assert.equal(row.used_quota, 8); assert.equal(row.total_quota, 50); assert.equal(row.has_snapshot, 1);
  assert.deepEqual(f.runtime.store.credentials(row).proxy, { mode: 'direct' }); assert.equal(f.runtime.store.runs().length, 0);
  assert.deepEqual(f.observed, []); assert.equal(f.state.browserLaunches, 0);
});

test('concurrent identical manual requests save once and an expired but well-formed Session is stored without verification', async t => {
  const f = await fixture(t); f.state.delay = 75;
  const results = await Promise.all([f.post(BODY), f.post(BODY)]);
  for (const result of results) { assert.equal(result.status, 201); assert.equal(result.data.status, 'success'); }
  assert.equal(results[0].data.account_id, results[1].data.account_id); assert.equal(f.observed.length, 0);
  const expired = await f.post({ ...BODY, session: 'invalid-fixture-session', request_id: 'd'.repeat(32) });
  assert.equal(expired.status, 201); assert.equal(f.runtime.store.accounts().length, 2);
  const account = f.runtime.store.account(expired.data.account_id)!;
  assert.equal(f.runtime.store.credentials(account).session, 'invalid-fixture-session'); assert.equal(account.balance, null); assert.equal(account.has_snapshot, 0);
  const bootstrap = await fetch(f.origin + '/api/bootstrap', { headers: { cookie: f.cookie } }).then(response => response.json());
  assert.equal(bootstrap.authorization, null); assert.equal(f.runtime.imports.current(), null); assert.equal(f.runtime.store.runs().length, 0);
  assert.deepEqual(f.observed, []); assert.equal(f.state.browserLaunches, 0);
});

async function waitForRun(f: Awaited<ReturnType<typeof fixture>>, id: number): Promise<void> {
  const deadline = Date.now() + 3000;
  while (f.runtime.scheduler.isBusy(id) || !f.runtime.store.runs().some(run => run.account_id === id)) {
    if (Date.now() > deadline) throw new Error('API fixture task did not complete');
    await new Promise(resolve => setImmediate(resolve));
  }
}

test('the first explicit run verifies saved credentials before one check-in and records fresh money', async t => {
  const f = await fixture(t), saved = await f.post(BODY), id = saved.data.account_id;
  assert.equal(saved.status, 201); assert.equal(f.observed.length, 0); assert.equal(f.runtime.store.account(id)!.balance, null);
  // WAF browser transport has independent engine coverage. This local API test
  // isolates when verification begins, using the same real task and HTTP paths.
  f.runtime.providers.anyrouter.bypass_method = null; f.runtime.providers.anyrouter.waf_cookie_names = [];
  const started = await f.post({}, {}, `/api/accounts/${id}/run`);
  assert.equal(started.status, 202); assert.equal(started.data.queued, true); await waitForRun(f, id);
  assert.deepEqual(f.observed.map(request => [request.path, request.method]),
    [['/api/user/self', 'GET'], ['/api/user/checkin', 'GET'], ['/api/user/checkin', 'POST'], ['/api/user/checkin', 'GET'], ['/api/user/self', 'GET']]);
  for (const request of f.observed) { assert.equal(request.cookie, 'session=' + SESSION); assert.equal(request.user, '7'); }
  const row = f.runtime.store.account(id)!; assert.equal(row.status, 'success'); assert.equal(row.balance, 52); assert.equal(row.has_snapshot, 1);
  const run = f.runtime.store.runs()[0]; assert.equal(run.status, 'success'); assert.equal(run.reward, 2);
  assert.equal(f.state.browserLaunches, 0);
});

test('an expired Session is rejected on the first run without check-in or fabricated balances', async t => {
  const f = await fixture(t);
  const saved = await f.post({ ...BODY, session: 'invalid-fixture-session' }), id = saved.data.account_id;
  assert.equal(saved.status, 201); assert.deepEqual(f.observed, []);
  f.runtime.providers.anyrouter.bypass_method = null; f.runtime.providers.anyrouter.waf_cookie_names = [];
  const started = await f.post({}, {}, `/api/accounts/${id}/run`);
  assert.equal(started.status, 202); assert.equal(started.data.queued, true); await waitForRun(f, id);
  assert.deepEqual(f.observed, [{ method: 'GET', path: '/api/user/self', cookie: 'session=invalid-fixture-session', user: '7' }]);
  const row = f.runtime.store.account(id)!; assert.equal(row.status, 'manual_required'); assert.equal(row.balance, null); assert.equal(row.has_snapshot, 0);
  const run = f.runtime.store.runs()[0]; assert.equal(run.status, 'manual_required'); assert.equal(run.reward, null);
  assert.equal(f.state.browserLaunches, 0);
});

for (const provider of ['anyrouter', 'agentrouter']) {
  for (const identity of ['fixture-site-user', 'fixture-user@example.com']) {
    test(`${provider} password save accepts ${identity.includes('@') ? 'email' : 'username'} without Session/ID or immediate site requests`, async t => {
      const f = await fixture(t);
      const result = await f.post({ name: '本站密码账号', provider, email: identity,
        password: 'Fixture-Site-Password!', interval_hours: 6 }, {}, '/api/accounts');
      assert.equal(result.status, 201); assert.equal(f.runtime.store.accounts().length, 1);
      assert.deepEqual(f.observed, []); assert.equal(f.runtime.store.runs().length, 0);
      const row = f.runtime.store.account(result.data.id)!;
      assert.equal(row.auth_mode, 'password');
      const credentials = f.runtime.store.credentials(row);
      assert.equal(credentials.email, identity); assert.equal(credentials.password, 'Fixture-Site-Password!');
      assert.equal(credentials.session, undefined); assert.equal(credentials.api_user, undefined);
      assert.equal(row.encrypted.includes('Fixture-Site-Password!'), false);
      const catalog = await fetch(f.origin + '/api/bootstrap', { headers: { cookie: f.cookie } }).then(response => response.json());
      assert.equal(catalog.providers.find((site: { id: string }) => site.id === provider).preferred_auth_mode, 'password');
      assert.equal(JSON.stringify(catalog).includes('Fixture-Site-Password!'), false);
    });
  }
  test(`${provider} stored Session account can switch to site password without resubmitting Cookie or ID`, async t => {
    const f = await fixture(t);
    const id = f.runtime.store.addAccount({ name: '旧登录账号', provider, auth_mode: 'session', enabled: false,
      session: SESSION, api_user: '7', interval_hours: 12, proxy: { mode: 'direct' } });
    const response = await fetch(f.origin + '/api/accounts/' + id, { method: 'PUT',
      headers: { cookie: f.cookie, origin: f.origin, 'x-csrf-token': f.csrf, 'content-type': 'application/json' },
      body: JSON.stringify({ auth_mode: 'password', email: 'fixture-site-user', password: 'Fixture-Site-Password!' }) });
    assert.equal(response.status, 200); assert.deepEqual(f.observed, []);
    const row = f.runtime.store.account(id)!;
    assert.equal(row.auth_mode, 'password'); assert.equal(row.enabled, 0); assert.equal(row.interval_hours, 12);
    assert.deepEqual(f.runtime.store.credentials(row), { email: 'fixture-site-user', password: 'Fixture-Site-Password!', proxy: { mode: 'direct' } });
    assert.equal(f.runtime.store.accounts().length, 1); assert.equal(f.runtime.store.runs().length, 0);
  });
}
