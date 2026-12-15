import { test } from 'node:test';
import assert from 'node:assert/strict';
import { beginAccountLogin } from '../src/plugin-login.mjs';

function jwtFor(userId) {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ userId, exp: 1_900_000_000 })).toString('base64url')}.signature`;
}
const jwt = jwtFor('42');
const agreements = [
  { key: 'payg_terms', title: '按量付费协议', version: '1.1', url: 'https://portal.test/agreement-token' },
  { key: 'content_storage', title: '内容存储协议', version: '1.1', url: 'https://portal.test/agreement-data-token' },
];

function fixtureFetch(calls) {
  return async (input, init = {}) => {
    const url = new URL(input);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init.method ?? 'GET', body, headers: init.headers });
    let result;
    if (url.pathname === '/api/captcha/encrypt_appid') {
      result = { code: 0, data: { signAppIdStr: 'signed-app-id' } };
    } else if (url.pathname === '/api/account/code/send_by_phone_v3') {
      result = { code: 0, data: {} };
    } else if (url.pathname === '/api/account/v2/login/phone_code') {
      const accountPhone = body.phone.replace(/^\+86/, '');
      const userId = accountPhone.endsWith('01') ? '1' : accountPhone.endsWith('02') ? '2' : '42';
      result = { code: 0, data: { token: jwtFor(userId) } };
    } else if (url.pathname === '/api/v1/auth/me') {
      const token = new Headers(init.headers).get('Authorization')?.replace(/^Bearer /, '');
      const userId = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).userId;
      result = { userId, phone: userId === '42' ? '13000000000' : `1300000000${userId}` };
    } else if (url.pathname === '/portal-config') {
      result = { payg_agreements: agreements.map((agreement, index) => ({
        ...agreement,
        url: index === 0 ? '/agreement-token' : '/agreement-data-token',
      })) };
    } else if (url.pathname.endsWith('/api-keys') && (init.method ?? 'GET') === 'GET') {
      result = [];
    } else if (url.pathname.endsWith('/api-keys') && init.method === 'POST') {
      const headers = new Headers(init.headers);
      const auth = headers.get('X-Bohrium-Token') ?? headers.get('Authorization')?.replace(/^Bearer /, '');
      const userId = JSON.parse(Buffer.from(auth.split('.')[1], 'base64url').toString()).userId;
      result = { id: `key-${userId}`, name: 'Magpie', key: userId === '42' ? 'gateway-secret' : `gateway-${userId}` };
    } else {
      throw new Error(`Unexpected fixture request ${init.method ?? 'GET'} ${url.pathname}`);
    }
    return Response.json(result);
  };
}

async function postLocal(url, route, value) {
  return fetch(new URL(route, url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify(value),
  });
}

test('账号登录先取得当前协议，明确同意后返回 OAuth 与 Magpie 密钥元数据', async t => {
  const calls = [];
  const controller = new AbortController();
  const login = await beginAccountLogin({
    phone: '13000000000', signal: controller.signal,
    fetch: fixtureFetch(calls),
    platformUrl: 'https://platform.test',
    apiBaseUrl: 'https://agent.test',
    portalUrl: 'https://portal.test',
  });
  t.after(() => controller.abort());
  const callback = login.callback('oauth-state');
  callback.catch(() => {});
  const verify = await postLocal(login.url, '/verify', { ret: 0, ticket: 'human-ticket', randstr: 'human-randstr' });
  assert.equal(verify.status, 200);
  const captchaConfig = await (await fetch(new URL('/config', login.url))).json();
  assert.equal(captchaConfig.phone, '13000000000');
  assert.equal(JSON.stringify(captchaConfig).includes(jwt), false);
  assert.equal(JSON.stringify(captchaConfig).includes('gateway-secret'), false);
  const browserLogin = await postLocal(login.url, '/login', { code: '012345' });
  const loginJson = await browserLogin.json();
  assert.deepEqual(loginJson.agreements, agreements);
  assert.equal(JSON.stringify(loginJson).includes(jwt), false);
  assert.equal(JSON.stringify(loginJson).includes('gateway-secret'), false);
  const statusJson = await (await fetch(new URL('/status', login.url))).json();
  assert.equal(statusJson.loginAuthenticated, true);
  assert.equal(JSON.stringify(statusJson).includes(jwt), false);
  assert.equal(JSON.stringify(statusJson).includes('gateway-secret'), false);
  assert.equal(calls.some(call => call.url.pathname.endsWith('/api-keys') && call.method === 'POST'), false);

  const setup = await postLocal(login.url, '/setup', {
    agreements: agreements.map(({ key, version }) => ({ key, version })),
  });
  const setupJson = await setup.json();
  assert.deepEqual(setupJson, { configured: true });
  assert.equal(JSON.stringify(setupJson).includes('gateway-secret'), false);
  const result = await callback;
  assert.deepEqual(result, {
    type: 'success', access: jwt, refresh: jwt, expires: 1_900_000_000_000,
    accountId: '13000000000', uid: '42', gatewayKey: 'gateway-secret',
    gatewayKeyId: 'key-42', autoTasks: true,
  });
  const create = calls.find(call => call.url.pathname.endsWith('/api-keys') && call.method === 'POST');
  assert.deepEqual(create.body, {
    name: 'Magpie', payment_method: 'photon_only',
    agreements: agreements.map(({ key, version }) => ({ key, version })),
  });
  assert.equal(calls.findIndex(call => call.url.pathname.endsWith('/api-keys') && call.method === 'POST') > calls.findIndex(call => call.url.pathname === '/portal-config'), true);
});

test('两个独立登录桥按各自手机号完成并发登录', async t => {
  const calls = [];
  const firstController = new AbortController();
  const secondController = new AbortController();
  const first = await beginAccountLogin({ phone: '13000000001', signal: firstController.signal, fetch: fixtureFetch(calls), platformUrl: 'https://platform.test', apiBaseUrl: 'https://agent.test', portalUrl: 'https://portal.test' });
  const second = await beginAccountLogin({ phone: '13000000002', signal: secondController.signal, fetch: fixtureFetch(calls), platformUrl: 'https://platform.test', apiBaseUrl: 'https://agent.test', portalUrl: 'https://portal.test' });
  const callbacks = [first.callback('first'), second.callback('second')];
  t.after(() => { firstController.abort(); secondController.abort(); });
  for (const bridge of [first, second]) {
    const verify = await postLocal(bridge.url, '/verify', { ret: 0, ticket: `ticket-${bridge.url}`, randstr: 'randstr' });
    assert.equal(verify.status, 200);
    await postLocal(bridge.url, '/login', { code: '012345' });
    await postLocal(bridge.url, '/setup', { agreements: agreements.map(({ key, version }) => ({ key, version })) });
  }
  const results = await Promise.all(callbacks);
  assert.deepEqual(results.map(result => result.accountId), ['13000000001', '13000000002']);
  assert.deepEqual(results.map(result => result.uid), ['1', '2']);
  assert.deepEqual(results.map(result => result.gatewayKey), ['gateway-1', 'gateway-2']);
});

test('调用方取消会关闭本地登录桥并拒绝 OAuth callback', async () => {
  const controller = new AbortController();
  const login = await beginAccountLogin({
    phone: '13000000000', signal: controller.signal,
    fetch: fixtureFetch([]), platformUrl: 'https://platform.test',
    apiBaseUrl: 'https://agent.test', portalUrl: 'https://portal.test',
  });
  const callback = login.callback('oauth-state');
  controller.abort(new Error('authorization cancelled'));
  await assert.rejects(callback, /authorization cancelled/);
  await assert.rejects(fetch(new URL('/status', login.url)));
});
