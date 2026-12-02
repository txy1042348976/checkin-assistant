import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../server/config.js';
import { CheckinEngine, checkinMonth, classifyCheckinResponse } from '../server/engine.js';
import { PROVIDERS } from '../server/providers.js';
import type { AccountRow, Credentials } from '../server/types.js';

const SESSION = 'isolated-any-password-issued-session';
const PASSWORD = 'isolated-any-site-password';
const user = (id = 7, quota = 25_000_000) => ({ success: true, data: { id, quota, used_quota: 5_000_000 } });
const status = (checked: unknown) => ({ success: true, data: { stats: { checked_in_today: checked } } });
interface Reply { status?: number; body?: unknown; type?: string; disconnect?: boolean }
interface Options {
  checked?: boolean;
  login?: Reply;
  states?: Reply[];
  selves?: Reply[];
  post?: Reply;
  timezone?: string;
}
interface Observed { path: string; method: string; month: string | null; cookie: string; user: string; body: unknown }
function row(): AccountRow {
  return { id: 1, name: 'Any 密码隔离账号', provider: 'anyrouter', auth_mode: 'password', encrypted: 'fixture', enabled: 1,
    status: 'idle', last_run: null, next_run: null, last_message: '', balance: null, used_quota: null, total_quota: null,
    has_snapshot: 0, interval_hours: 6, created_at: '2026-01-01T00:00:00Z', login_via: null };
}
const credentials = (extra: Partial<Credentials> = {}): Credentials => ({ email: 'any-fixture-user', password: PASSWORD,
  proxy: { mode: 'direct' }, ...extra });
function respond(response: ServerResponse, reply: Reply, cookies?: string[]): void {
  if (reply.disconnect) { response.destroy(); return; }
  const type = reply.type ?? 'application/json';
  response.writeHead(reply.status ?? 200, { 'Content-Type': type, ...(cookies ? { 'Set-Cookie': cookies } : {}) });
  response.end(type.includes('json') ? JSON.stringify(reply.body) : String(reply.body));
}
async function fixture(t: TestContext, options: Options = {}) {
  const provider = structuredClone(PROVIDERS.anyrouter);
  assert.equal(provider.template, 'newapi');
  assert.equal(provider.sign_in_path, '/api/user/checkin');
  assert.equal(provider.check_in_status, true);
  // Browser/WAF behavior is exercised by the builtin browser fixture separately.
  provider.bypass_method = null; provider.waf_cookie_names = [];
  const observed: Observed[] = [];
  let stateReads = 0, selfReads = 0, posted = false;
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    const url = new URL(request.url!, 'http://localhost');
    observed.push({ path: url.pathname, method: request.method!, month: url.searchParams.get('month'),
      cookie: request.headers.cookie ?? '', user: String(request.headers[provider.api_user_key] ?? ''),
      body: raw ? JSON.parse(raw) as unknown : undefined });
    if (url.pathname === provider.login_api_path && request.method === 'POST') {
      return respond(response, options.login ?? { body: { success: true, data: { id: 7 } } },
        [`session=${SESSION}; Path=/; HttpOnly; SameSite=Lax`]);
    }
    if (url.pathname === provider.user_info_path && request.method === 'GET') {
      return respond(response, options.selves?.[selfReads++] ?? { body: user(7, posted ? 26_000_000 : 25_000_000) });
    }
    if (url.pathname === provider.sign_in_path && request.method === 'GET') {
      return respond(response, options.states?.[stateReads++] ?? { body: status(options.checked === true || posted) });
    }
    if (url.pathname === provider.sign_in_path && request.method === 'POST') {
      posted = true;
      return respond(response, options.post ?? { body: { success: true, data: { checkin_date: '2026-12-01', quota_awarded: 1_000_000 } } });
    }
    respond(response, { status: 404, body: { success: false } });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  provider.domain = `http://127.0.0.1:${address.port}`;
  const timezone = options.timezone ?? 'Asia/Shanghai';
  const engine = new CheckinEngine({ providers: { anyrouter: provider },
    config: loadConfig({}, { testMode: true, timezone, defaultProxyUrl: undefined }) });
  t.after(async () => {
    await engine.close(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return { engine, observed, provider, timezone };
}

test('Any password derives its own Session and ID, queries standard status and submits exactly one new-path check-in', async t => {
  const f = await fixture(t, { timezone: 'Pacific/Kiritimati' });
  const result = await f.engine.run(row(), credentials());
  assert.deepEqual(f.observed.map(call => [call.path, call.method]), [
    ['/api/user/login', 'POST'], ['/api/user/self', 'GET'], ['/api/user/checkin', 'GET'],
    ['/api/user/checkin', 'POST'], ['/api/user/checkin', 'GET'], ['/api/user/self', 'GET'],
  ]);
  assert.deepEqual(f.observed[0].body, { username: 'any-fixture-user', password: PASSWORD });
  assert.equal(f.observed[0].cookie, ''); assert.equal(f.observed[0].user, '');
  for (const call of f.observed.slice(1)) {
    assert.equal(call.cookie, 'session=' + SESSION); assert.equal(call.user, '7');
  }
  const months = f.observed.filter(call => call.path === '/api/user/checkin' && call.method === 'GET').map(call => call.month);
  assert.deepEqual(months, [checkinMonth(f.timezone), checkinMonth(f.timezone)]);
  assert.equal(result.status, 'success'); assert.equal(result.before_balance, 50); assert.equal(result.after_balance, 52);
  assert.equal(result.reward, 2); assert.equal(result._session_update?.session, SESSION); assert.equal(result._session_update?.api_user, '7');
  assert.equal(result.message.includes(PASSWORD), false); assert.equal(result.message.includes(SESSION), false);
  assert.equal(f.observed.some(call => call.path === '/api/user/sign_in'), false);
});

test('Any already checked status skips every check-in POST and synchronizes the verified balance', async t => {
  const f = await fixture(t, { checked: true });
  const result = await f.engine.run(row(), credentials());
  assert.equal(result.status, 'already_checked'); assert.equal(result.reward, 0);
  assert.equal(result.after_balance, 50); assert.equal(result.total_quota, 60);
  assert.equal(result._session_update?.session, SESSION);
  assert.deepEqual(f.observed.map(call => [call.path, call.method]), [
    ['/api/user/login', 'POST'], ['/api/user/self', 'GET'], ['/api/user/checkin', 'GET'],
  ]);
});

for (const entry of [
  { name: 'missing stats', reply: { body: { success: true, data: {} } } },
  { name: 'string false', reply: { body: status('false') } },
  { name: 'string true', reply: { body: status('true') } },
  { name: 'numeric zero', reply: { body: status(0) } },
  { name: 'failed business response', reply: { body: { success: false, data: { stats: { checked_in_today: false } } } } },
  { name: 'temporary HTTP failure', reply: { status: 503, body: status(false) } },
  { name: 'non-JSON success', reply: { type: 'text/plain', body: JSON.stringify(status(false)) } },
  { name: 'network failure', reply: { disconnect: true } },
] satisfies { name: string; reply: Reply }[]) {
  test(`Any unknown status (${entry.name}) never becomes permission to submit a check-in`, async t => {
    const f = await fixture(t, { states: [entry.reply] });
    const result = await f.engine.run(row(), credentials());
    assert.equal(result.status, 'failed'); assert.equal(result.reward, null);
    assert.match(result.message, /尚未发送签到请求/);
    assert.equal(result.after_balance, 50); assert.equal(result._session_update?.api_user, '7');
    assert.equal(f.observed.filter(call => call.path === '/api/user/checkin' && call.method === 'POST').length, 0);
    assert.equal(f.observed.filter(call => call.path === '/api/user/login').length, 1);
    assert.equal(f.observed.filter(call => call.path === '/api/user/checkin').length, 1);
  });
}

for (const reply of [
  { status: 401, body: { success: false } }, { status: 403, body: { success: false } },
  { status: 429, body: { success: false } }, { type: 'text/html', body: '<h1>访问验证</h1>' },
] satisfies Reply[]) {
  test(`Any guarded or refused status (${reply.status ?? reply.type}) requires manual handling and sends no check-in`, async t => {
    const f = await fixture(t, { states: [reply] });
    const result = await f.engine.run(row(), credentials());
    assert.equal(result.status, 'manual_required'); assert.equal(result.reward, null); assert.equal(result.after_balance, 50);
    assert.match(result.message, /尚未发送签到请求/);
    assert.equal(f.observed.filter(call => call.path === '/api/user/checkin' && call.method === 'POST').length, 0);
  });
}

test('Any explicit JSON HTTP 400 duplicate result is already_checked while keeping a single submission', async t => {
  const f = await fixture(t, { post: { status: 400, body: { success: false, message: '今日已签到，请勿重复签到' } } });
  const result = await f.engine.run(row(), credentials());
  assert.equal(result.status, 'already_checked'); assert.equal(result.reward, 0);
  assert.equal(f.observed.filter(call => call.path === '/api/user/checkin' && call.method === 'POST').length, 1);
});

test('Any generic HTTP 400 failure never becomes successful just because it contains a success-shaped body', async t => {
  const f = await fixture(t, { post: { status: 400, body: { success: true, message: 'invalid request' } } });
  const result = await f.engine.run(row(), credentials());
  assert.equal(result.status, 'failed'); assert.equal(result.reward, null);
  assert.equal(f.observed.filter(call => call.path === '/api/user/checkin' && call.method === 'POST').length, 1);
  assert.equal(f.observed.filter(call => call.path === '/api/user/checkin' && call.method === 'GET').length, 1);
});

test('HTTP 400 duplicate exception requires the standard protocol, JSON content type and explicit business failure', () => {
  const reply = { status: 400, headers: { 'content-type': 'application/json' }, body: { success: false, message: 'already checked in today' }, text: '' };
  assert.equal(classifyCheckinResponse(PROVIDERS.anyrouter, reply).status, 'already_checked');
  assert.equal(classifyCheckinResponse({ ...PROVIDERS.anyrouter, template: 'sign_in' }, reply).status, 'failed');
  assert.equal(classifyCheckinResponse(PROVIDERS.anyrouter, { ...reply, headers: { 'content-type': 'text/plain' } }).status, 'failed');
  assert.equal(classifyCheckinResponse(PROVIDERS.anyrouter, { ...reply, body: { success: 'false', message: 'already checked' } }).status, 'failed');
  assert.equal(classifyCheckinResponse(PROVIDERS.anyrouter, { ...reply, status: 500 }).status, 'failed');
});

for (const httpStatus of [200, 400]) {
  test(`Any duplicate recognition rejects negative, failed, historical and malformed messages (HTTP ${httpStatus})`, () => {
    const reply = (body: unknown, contentType = 'application/json') => ({ status: httpStatus,
      headers: { 'content-type': contentType }, body, text: '' });
    for (const message of ['签到失败，请勿重复签到', '您尚未签到，请勿重复签到', '请勿重复签到',
      'not already checked in today', 'not already signed in today', 'already checked in yesterday',
      '昨日已签到', '昨天已经签到过了', '今日未签到，昨天已签到', '已签到状态查询失败']) {
      assert.equal(classifyCheckinResponse(PROVIDERS.anyrouter, reply({ success: false, message })).status, 'failed', message);
    }
    for (const body of [{ message: '今日已签到' }, { success: 'false', message: '今日已签到' }]) {
      assert.equal(classifyCheckinResponse(PROVIDERS.anyrouter, reply(body)).status, 'failed');
    }
    assert.equal(classifyCheckinResponse(PROVIDERS.anyrouter,
      reply({ success: false, message: '今日已签到' }, 'text/plain')).status, 'failed');
  });
}

test('Any affirmative duplicate messages retain standard JSON semantics', () => {
  for (const httpStatus of [200, 400]) {
    for (const message of ['今日已签到，请勿重复签到', '今天已经签到过了', '已经签到',
      'already checked', 'already checked in today', 'You have already signed in today.']) {
      assert.equal(classifyCheckinResponse(PROVIDERS.anyrouter, { status: httpStatus,
        headers: { 'content-type': 'application/json' }, body: { success: false, message }, text: '' }).status,
      'already_checked', message);
    }
  }
  assert.equal(classifyCheckinResponse(PROVIDERS.anyrouter, { status: 200,
    headers: { 'content-type': 'application/json' }, body: { success: true, message: '今日已签到' }, text: '' }).status,
  'success', 'a successful POST is a new confirmation, not a skipped duplicate');
});

for (const httpStatus of [200, 400]) {
  test(`Any duplicate POST cannot override a fresh explicit not-checked status (HTTP ${httpStatus})`, async t => {
    const f = await fixture(t, { states: [{ body: status(false) }, { body: status(false) }],
      post: { status: httpStatus, body: { success: false, message: '今日已签到，请勿重复签到' } },
      selves: [{ body: user() }, { body: user() }] });
    const result = await f.engine.run(row(), credentials());
    assert.equal(result.status, 'failed'); assert.equal(result.reward, null);
    assert.equal(result.before_balance, 50); assert.equal(result.after_balance, 50);
    assert.match(result.message, /冲突/); assert.match(result.message, /停止自动重试/);
    assert.equal(result._session_update?.api_user, '7');
    assert.deepEqual(f.observed.map(call => [call.path, call.method]), [
      ['/api/user/login', 'POST'], ['/api/user/self', 'GET'], ['/api/user/checkin', 'GET'],
      ['/api/user/checkin', 'POST'], ['/api/user/checkin', 'GET'], ['/api/user/self', 'GET'],
    ]);
  });
}

test('Any lost check-in response never retries login, the new check-in POST or the old endpoint', async t => {
  const f = await fixture(t, { post: { disconnect: true } });
  const result = await f.engine.run(row(), credentials());
  assert.equal(result.status, 'failed'); assert.equal(result.reward, null); assert.match(result.message, /停止自动重试/);
  assert.equal(f.observed.filter(call => call.path === '/api/user/login').length, 1);
  assert.equal(f.observed.filter(call => call.path === '/api/user/checkin' && call.method === 'POST').length, 1);
  assert.equal(f.observed.some(call => call.path === '/api/user/sign_in'), false);
});

for (const failedRead of [{ status: 503, body: { success: false } }, { disconnect: true }, { body: status(false) }] satisfies Reply[]) {
  test(`Any confirmed success survives a failed or unsynchronized status refresh (${failedRead.status ?? (failedRead.disconnect ? 'network' : 'false')})`, async t => {
    const f = await fixture(t, { states: [{ body: status(false) }, failedRead] });
    const result = await f.engine.run(row(), credentials());
    assert.equal(result.status, 'success'); assert.equal(result.reward, 2); assert.equal(result.after_balance, 52);
    assert.match(result.message, /保留接口已确认的结果/);
    assert.equal(f.observed.filter(call => call.path === '/api/user/checkin' && call.method === 'POST').length, 1);
  });
}

test('Any confirmed submission survives a failed final self read without fabricating the reward or after balance', async t => {
  const f = await fixture(t, { selves: [{ body: user() }, { status: 503, body: { success: false } }] });
  const result = await f.engine.run(row(), credentials());
  assert.equal(result.status, 'success'); assert.equal(result.reward, null); assert.equal(result.after_balance, undefined);
  assert.equal(result._session_update?.session, SESSION); assert.match(result.message, /保留上次余额/);
  assert.equal(f.observed.filter(call => call.path === '/api/user/checkin' && call.method === 'POST').length, 1);
});

test('Any identity mismatch stops before status or check-in and never persists the issued Session', async t => {
  const f = await fixture(t, { selves: [{ body: user(8) }] });
  const result = await f.engine.run(row(), credentials());
  assert.equal(result.status, 'failed'); assert.equal(result._session_update, undefined); assert.equal(result.after_balance, undefined);
  assert.equal(f.observed.some(call => call.path === '/api/user/checkin'), false);
});

test('Any saved identity mismatch stops at password login and performs no self/status/check-in', async t => {
  const f = await fixture(t);
  const result = await f.engine.run(row(), credentials({ api_user: '8' }));
  assert.equal(result.status, 'manual_required'); assert.equal(result._session_update, undefined);
  assert.deepEqual(f.observed.map(call => [call.path, call.method]), [['/api/user/login', 'POST']]);
});

test('check-in months follow the configured calendar across UTC, year-end and leap-month boundaries', () => {
  assert.equal(checkinMonth('Asia/Shanghai', new Date('2026-11-30T16:30:00Z')), '2026-12');
  assert.equal(checkinMonth('America/Los_Angeles', new Date('2026-12-01T00:30:00Z')), '2026-11');
  assert.equal(checkinMonth('Asia/Shanghai', new Date('2026-12-31T16:30:00Z')), '2027-01');
  assert.equal(checkinMonth('Pacific/Kiritimati', new Date('2028-02-29T12:30:00Z')), '2028-03');
});
