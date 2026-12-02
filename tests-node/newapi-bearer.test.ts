import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../server/config.js';
import { CheckinEngine, checkinMonth } from '../server/engine.js';
import { PROVIDERS } from '../server/providers.js';
import type { AccountRow, Credentials, RunResult } from '../server/types.js';

// Synthetic credentials only. The fixture reproduces the modern New API login
// envelope without creating a Cookie session or connecting to any real site.
const TOKEN = 'fixture-modern-newapi-access-token';
const PASSWORD = 'fixture-modern-newapi-site-password';
const OLD_SESSION = 'fixture-modern-newapi-stale-session';
const SID = 'fixture-modern-newapi-session-metadata-id';

interface Reply { status?: number; type?: string; body?: unknown; disconnect?: boolean }
interface Options { login?: Reply; checked?: boolean; selfId?: number; post?: Reply; state?: Reply }
interface Call { path: string; method: string; month: string | null; turnstile: string | null; bearer: string; cookie: string; user: string; uiHeader: string; body: unknown }

const account = (): AccountRow => ({
  id: 1, name: 'New API Bearer fixture', provider: 'anyrouter', auth_mode: 'password', encrypted: 'synthetic',
  enabled: 1, status: 'idle', last_run: null, next_run: null, last_message: '', balance: null, used_quota: null,
  total_quota: null, has_snapshot: 0, interval_hours: 6, created_at: '2026-12-01T00:00:00Z', login_via: null,
});
const credentials = (extra: Partial<Credentials> = {}): Credentials => ({
  email: 'fixture-modern-newapi-user', password: PASSWORD, proxy: { mode: 'direct' }, ...extra,
});
const envelope = (overrides: Record<string, unknown> = {}) => ({ success: true, data: {
  access_token: TOKEN, token_type: 'Bearer', access_expires_at: 2_000_000_000,
  session: { sid: SID, current: true, login_method: 'password', expires_at: 2_000_000_000 },
  user: { id: 7, username: 'fixture-modern-newapi-user', quota: 0, used_quota: 0 }, ...overrides,
} });
const profile = (id = 7, posted = false) => ({ success: true, data: {
  id, username: 'fixture-modern-newapi-user', quota: posted ? 26_000_000 : 25_000_000, used_quota: 5_000_000,
} });
const state = (checked: boolean) => ({ success: true, data: { stats: { checked_in_today: checked } } });

function respond(response: ServerResponse, reply: Reply): void {
  if (reply.disconnect) { response.destroy(); return; }
  const type = reply.type ?? 'application/json';
  response.writeHead(reply.status ?? 200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  response.end(type.includes('json') ? JSON.stringify(reply.body) : String(reply.body ?? ''));
}

async function fixture(t: TestContext, options: Options = {}) {
  const provider = structuredClone(PROVIDERS.anyrouter);
  // Real Chromium/WAF coverage lives in engine.test.ts; this suite exercises the
  // production HTTP adapter against the same auth contract independently.
  provider.bypass_method = null; provider.waf_cookie_names = [];
  const calls: Call[] = [];
  let posted = false;
  const server = createServer(async (request, response) => {
    let text = ''; for await (const chunk of request) text += chunk;
    const url = new URL(request.url!, 'http://localhost');
    const call: Call = { path: url.pathname, method: request.method!, month: url.searchParams.get('month'), turnstile: url.searchParams.get('turnstile'),
      bearer: request.headers.authorization ?? '', cookie: request.headers.cookie ?? '',
      user: String(request.headers[provider.api_user_key] ?? ''), uiHeader: String(request.headers['x-user-ui-request'] ?? ''),
      body: text ? JSON.parse(text) as unknown : undefined };
    calls.push(call);
    if (url.pathname === provider.login_api_path && call.method === 'POST') {
      if (call.turnstile !== '') return respond(response, { status: 400, body: { success: false, message: 'Expected empty Turnstile query parameter' } });
      if (JSON.stringify(call.body) !== JSON.stringify({ username: 'fixture-modern-newapi-user', password: PASSWORD })
        || call.bearer || /(?:^|;\s*)session=/.test(call.cookie)) {
        return respond(response, { status: 401, body: { success: false, message: 'Unexpected login credentials or cached session' } });
      }
      return respond(response, options.login ?? { body: envelope() });
    }
    // These assertions are enforced by HTTP responses as well as checked below:
    // merely accepting the nested profile cannot make the fixture pass.
    if (call.bearer !== `Bearer ${TOKEN}` || call.user !== '7' || /(?:^|;\s*)session=/.test(call.cookie)) {
      return respond(response, { status: 401, body: { success: false, message: 'Fresh Bearer and matching user header required' } });
    }
    if (url.pathname === provider.user_info_path && call.method === 'GET') {
      return respond(response, { body: profile(options.selfId ?? 7, posted) });
    }
    if (url.pathname === provider.sign_in_path && call.method === 'GET') {
      return respond(response, options.state ?? { body: state(options.checked === true || posted) });
    }
    if (url.pathname === provider.sign_in_path && call.method === 'POST') {
      posted = true;
      return respond(response, options.post ?? { body: { success: true, data: { quota_awarded: 1_000_000 } } });
    }
    respond(response, { status: 404, body: { success: false } });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  provider.domain = `http://127.0.0.1:${address.port}`;
  const engine = new CheckinEngine({ providers: { anyrouter: provider },
    config: loadConfig({}, { testMode: true, timezone: 'Asia/Shanghai', defaultProxyUrl: undefined }) });
  t.after(async () => {
    await engine.close(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return { engine, calls, business: () => calls.filter(call => call.path.startsWith('/api/user/')) };
}

function assertNoBearerPersistence(result: RunResult): void {
  assert.equal(result._session_update?.api_user, '7');
  assert.equal(result._session_update?.session, undefined, 'Bearer is not saved as a Cookie session');
  const serialized = JSON.stringify(result);
  for (const value of [TOKEN, PASSWORD, OLD_SESSION, SID]) assert.equal(serialized.includes(value), false);
  assert.equal(Object.hasOwn(result._session_update ?? {}, 'access_token'), false);
  assert.equal(Object.hasOwn(result._session_update ?? {}, 'refresh_token'), false);
}

test('modern New API nested user and Bearer authenticate every HTTP self/status/check-in read', async t => {
    const f = await fixture(t);
    const result = await f.engine.run(account(), credentials({ session: OLD_SESSION }));
    assert.equal(result.status, 'success'); assert.equal(result.reward, 2);
    assert.equal(result.before_balance, 50); assert.equal(result.after_balance, 52); assert.equal(result.total_quota, 62);
    assert.deepEqual(f.business().map(call => [call.path, call.method]), [
      ['/api/user/login', 'POST'], ['/api/user/self', 'GET'], ['/api/user/checkin', 'GET'],
      ['/api/user/checkin', 'POST'], ['/api/user/checkin', 'GET'], ['/api/user/self', 'GET'],
    ]);
    const [login, ...authenticated] = f.business();
    assert.equal(login.bearer, ''); assert.equal(login.user, '');
    assert.equal(login.turnstile, '', 'modern New API password login includes its required empty Turnstile query parameter');
    assert.equal(f.calls.some(call => call.cookie.includes(OLD_SESSION)), false);
    for (const call of authenticated) {
      assert.equal(call.bearer, `Bearer ${TOKEN}`); assert.equal(call.user, '7');
      assert.equal(call.uiHeader, '', 'Sub2API-only UI header is not sent to New API');
      assert.equal(/(?:^|;\s*)session=/.test(call.cookie), false, 'session metadata is never installed as a Cookie');
    }
    assert.deepEqual(authenticated.filter(call => call.method === 'GET' && call.path === '/api/user/checkin')
      .map(call => call.month), [checkinMonth('Asia/Shanghai'), checkinMonth('Asia/Shanghai')]);
    assertNoBearerPersistence(result);
});

test('modern New API already checked GET skips POST while synchronizing a fresh verified profile', async t => {
  const f = await fixture(t, { checked: true });
  const result = await f.engine.run(account(), credentials());
  assert.equal(result.status, 'already_checked'); assert.equal(result.reward, 0); assert.equal(result.after_balance, 50);
  assert.deepEqual(f.business().map(call => [call.path, call.method]), [
    ['/api/user/login', 'POST'], ['/api/user/self', 'GET'], ['/api/user/checkin', 'GET'],
  ]);
  assertNoBearerPersistence(result);
});

for (const invalid of [
  { name: 'missing access token', fields: { access_token: undefined } },
  { name: 'empty access token', fields: { access_token: '' } },
  { name: 'object access token', fields: { access_token: { token: TOKEN } } },
  { name: 'header injection token', fields: { access_token: 'fixture\r\nInjected: value' } },
  { name: 'missing token type', fields: { token_type: undefined } },
  { name: 'wrong token type', fields: { token_type: 'Basic' } },
  { name: 'non-string token type', fields: { token_type: true } },
] satisfies { name: string; fields: Record<string, unknown> }[]) {
  test(`modern New API ${invalid.name} never authenticates or submits a check-in`, async t => {
    const f = await fixture(t, { login: { body: envelope(invalid.fields) } });
    const result = await f.engine.run(account(), credentials());
    assert.equal(result.status, 'manual_required'); assert.equal(result._session_update, undefined);
    assert.equal(result.after_balance, undefined); assert.equal(result.reward, null);
    assert.deepEqual(f.business().map(call => [call.path, call.method]), [['/api/user/login', 'POST']]);
    assert.equal(result.message.includes(TOKEN), false); assert.equal(result.message.includes(PASSWORD), false);
    assert.doesNotMatch(result.message, /身份不一致/);
  });
}

test('modern New API matching login cannot replace a saved different user ID', async t => {
  const f = await fixture(t);
  const result = await f.engine.run(account(), credentials({ api_user: '8' }));
  assert.equal(result.status, 'manual_required'); assert.equal(result._session_update, undefined);
  assert.equal(result.after_balance, undefined); assert.match(result.message, /身份/);
  assert.deepEqual(f.business().map(call => [call.path, call.method]), [['/api/user/login', 'POST']]);
});

test('modern New API self identity must match nested login user before status or persistence', async t => {
  const f = await fixture(t, { selfId: 8 });
  const result = await f.engine.run(account(), credentials());
  assert.equal(result.status, 'failed'); assert.equal(result._session_update, undefined); assert.equal(result.after_balance, undefined);
  assert.match(result.message, /身份/);
  assert.deepEqual(f.business().map(call => [call.path, call.method]), [['/api/user/login', 'POST'], ['/api/user/self', 'GET']]);
});

for (const id of [0, undefined]) test(`modern New API successful login without a valid nested identity (${id}) stops before self`, async t => {
  const f = await fixture(t, { login: { body: envelope({ user: { id, username: 'fixture-modern-newapi-user' } }) } });
  const result = await f.engine.run(account(), credentials());
  assert.equal(result.status, 'manual_required'); assert.equal(result._session_update, undefined);
  assert.equal(result.after_balance, undefined); assert.doesNotMatch(result.message, /身份不一致/);
  assert.deepEqual(f.business().map(call => [call.path, call.method]), [['/api/user/login', 'POST']]);
});

for (const refused of [
  { name: 'explicit business rejection', reply: { body: { success: false, message: `rejected ${TOKEN} ${PASSWORD}` } } },
  { name: 'HTTP 401', reply: { status: 401, body: { success: false } } },
  { name: 'HTTP 503 even with success-shaped data', reply: { status: 503, body: envelope() } },
  { name: 'WAF HTML success status', reply: { type: 'text/html', body: '<title>aliyun_waf</title><h1>访问验证</h1>' } },
  { name: 'non-JSON success-shaped text', reply: { type: 'text/plain', body: JSON.stringify(envelope()) } },
] satisfies { name: string; reply: Reply }[]) {
  test(`modern New API ${refused.name} reports login failure without claiming an identity conflict`, async t => {
    const f = await fixture(t, { login: refused.reply });
    const result = await f.engine.run(account(), credentials());
    assert.equal(['success', 'synced', 'already_checked'].includes(result.status), false);
    assert.equal(result._session_update, undefined); assert.equal(result.after_balance, undefined);
    assert.deepEqual(f.business().map(call => [call.path, call.method]), [['/api/user/login', 'POST']]);
    assert.doesNotMatch(result.message, /身份不一致/);
    assert.equal(result.message.includes(TOKEN), false); assert.equal(result.message.includes(PASSWORD), false);
  });
}

test('modern New API unknown status never permits a Bearer-authenticated check-in POST', async t => {
  const f = await fixture(t, { state: { body: { success: true, data: { stats: { checked_in_today: 'false' } } } } });
  const result = await f.engine.run(account(), credentials());
  assert.equal(result.status, 'failed'); assert.equal(result.reward, null); assert.equal(result.after_balance, 50);
  assert.match(result.message, /尚未发送签到请求/);
  assert.equal(f.business().filter(call => call.path === '/api/user/checkin' && call.method === 'POST').length, 0);
  assertNoBearerPersistence(result);
});

for (const httpStatus of [200, 400]) {
  test(`modern New API rejects a duplicate claim contradicted by fresh Bearer-authenticated status (HTTP ${httpStatus})`, async t => {
    const f = await fixture(t, { state: { body: state(false) },
      post: { status: httpStatus, body: { success: false, message: '今日已签到，请勿重复签到' } } });
    const result = await f.engine.run(account(), credentials());
    assert.equal(result.status, 'failed'); assert.equal(result.reward, null);
    assert.match(result.message, /冲突/); assert.match(result.message, /停止自动重试/);
    assert.deepEqual(f.business().map(call => [call.path, call.method]), [
      ['/api/user/login', 'POST'], ['/api/user/self', 'GET'], ['/api/user/checkin', 'GET'],
      ['/api/user/checkin', 'POST'], ['/api/user/checkin', 'GET'], ['/api/user/self', 'GET'],
    ]);
    for (const call of f.business().slice(1)) {
      assert.equal(call.bearer, `Bearer ${TOKEN}`); assert.equal(call.user, '7');
    }
    assertNoBearerPersistence(result);
  });
}

test('modern New API lost check-in response does not replay login, check-in, or the old endpoint', async t => {
  const f = await fixture(t, { post: { disconnect: true } });
  const result = await f.engine.run(account(), credentials());
  assert.equal(result.status, 'failed'); assert.equal(result.reward, null); assert.match(result.message, /停止自动重试/);
  assert.equal(f.business().filter(call => call.path === '/api/user/login').length, 1);
  assert.equal(f.business().filter(call => call.path === '/api/user/checkin' && call.method === 'POST').length, 1);
  assert.equal(f.business().some(call => call.path === '/api/user/sign_in'), false);
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
});
