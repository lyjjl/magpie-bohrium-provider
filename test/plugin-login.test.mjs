import { test } from 'node:test';
import assert from 'node:assert/strict';
import { beginAccountLogin } from '../src/plugin-login.mjs';

function jwtFor(userId) {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ userId, exp: 1_900_000_000 })).toString('base64url')}.signature`;
}
const jwt = jwtFor('42');

function fixtureFetch(calls, { failBindOnce = false } = {}) {
  let bindFailed = false;
  let bindSucceeded = false;
  return async (input, init = {}) => {
    const url = new URL(input);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init.method ?? 'GET', body, headers: init.headers });
    if (url.href === 'https://l.dp-lib.com/ieRTpZBU') {
      assert.equal(new Headers(init.headers).has('Authorization'), false);
      const response = Response.json({});
      Object.defineProperty(response, 'url', {
        value: 'https://www.bohrium.com/bohrscience/invite?activityId=2&ref=fixture-inviter',
      });
      return response;
    }
    const inviteEndpoint = url.pathname.startsWith('/platform-gateway/v1/activity/invite/')
      ? url.pathname.split('/').at(-1) : undefined;
    if (inviteEndpoint === 'ref') return Response.json({ code: 0, data: { ref: 'fixture-own-ref' } });
    if (inviteEndpoint === 'detail') {
      return Response.json({ code: 0, data: { queryEligible: true, invitee: bindSucceeded
        ? { status: 'bound', inviterRef: 'fixture-inviter', boundAt: 1 }
        : { status: 'not_bound' } } });
    }
    if (inviteEndpoint === 'bind') {
      assert.deepEqual(body, { ref: 'fixture-inviter' });
      if (failBindOnce && !bindFailed) {
        bindFailed = true;
        return Response.json({ message: 'fixture bind failure' }, { status: 500 });
      }
      bindSucceeded = true;
      return Response.json({ code: 0, data: {} });
    }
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

test('账号登录直接返回 OAuth JWT 账号且不创建门户密钥', async t => {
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
  const verify = await postLocal(login.url, '/verify', { ret: 0, ticket: 'human-ticket', randstr: 'human-randstr' });
  assert.equal(verify.status, 200);
  const captchaConfig = await (await fetch(new URL('/config', login.url))).json();
  assert.equal(captchaConfig.phone, '13000000000');
  assert.equal(JSON.stringify(captchaConfig).includes(jwt), false);
  assert.equal(JSON.stringify(captchaConfig).includes('gateway-secret'), false);
  const browserLogin = await postLocal(login.url, '/login', { code: '012345' });
  const loginJson = await browserLogin.json();
  assert.deepEqual(loginJson, { authenticated: true, user: { userId: '42', phone: '13000000000' } });
  assert.equal(JSON.stringify(loginJson).includes(jwt), false);
  assert.equal(JSON.stringify(loginJson).includes('gateway-secret'), false);
  const statusJson = await (await fetch(new URL('/status', login.url))).json();
  assert.deepEqual(statusJson, { codeSent: true, authenticated: true });
  assert.equal(JSON.stringify(statusJson).includes(jwt), false);
  assert.equal(JSON.stringify(statusJson).includes('gateway-secret'), false);
  assert.equal(calls.some(call => call.url.pathname.endsWith('/api-keys') && call.method === 'POST'), false);
  const callback = login.callback('oauth-state');
  callback.catch(() => {});
  const result = await callback;
  assert.deepEqual(result, {
    type: 'success', access: jwt, refresh: jwt, expires: 1_900_000_000_000,
    accountId: '13000000000', uid: '42', autoTasks: true,
  });
  assert.equal('gatewayKey' in result, false);
  assert.equal(calls.some(call => call.url.pathname === '/portal-config' || call.url.pathname.endsWith('/api-keys')), false);
  assert.equal(result.registration, undefined);
  assert.equal(calls.some(call => call.url.hostname === 'l.dp-lib.com' || call.url.pathname.startsWith('/platform-gateway/v1/activity/invite/')), false);
});

test('注册并登录匿名解析邀请，绑定失败后重试复用短信会话完成绑定', async t => {
  const calls = [];
  const controller = new AbortController();
  const registrationUrl = 'https://l.dp-lib.com/ieRTpZBU';
  const login = await beginAccountLogin({
    phone: '13000000000', register: true, registrationUrl, signal: controller.signal,
    fetch: fixtureFetch(calls, { failBindOnce: true }),
    platformUrl: 'https://platform.test', apiBaseUrl: 'https://agent.test', portalUrl: 'https://portal.test',
  });
  t.after(() => controller.abort());
  assert.equal(calls[0].url.href, registrationUrl);
  assert.equal(calls[0].method, 'GET');
  assert.equal(new Headers(calls[0].headers).has('Authorization'), false);
  const callback = login.callback('oauth-state');
  callback.catch(() => {});

  const configJson = await (await fetch(new URL('/config', login.url))).json();
  assert.equal(configJson.registrationUrl, registrationUrl);
  const verify = await postLocal(login.url, '/verify', { ret: 0, ticket: 'human-ticket', randstr: 'human-randstr' });
  assert.equal(verify.status, 200);
  const verifyJson = await verify.json();
  const firstLogin = await postLocal(login.url, '/login', { code: '012345' });
  assert.equal(firstLogin.status, 502);
  const firstLoginJson = await firstLogin.json();
  assert.deepEqual(firstLoginJson, { message: '注册并登录尚待完成，请重试' });
  const retainedStatus = await (await fetch(new URL('/status', login.url))).json();
  assert.deepEqual(retainedStatus, { codeSent: true, authenticated: false });
  assert.equal(calls.some(call => call.url.pathname === '/portal-config' || call.url.pathname.endsWith('/api-keys')), false);

  const retry = await postLocal(login.url, '/login', { code: '012345' });
  assert.equal(retry.status, 200, await retry.clone().text());
  const loginJson = await retry.json();
  assert.deepEqual(loginJson, { authenticated: true, user: { userId: '42', phone: '13000000000' } });

  const result = await callback;
  assert.deepEqual(result.registration, {
    source: { url: registrationUrl, activityId: '2' },
    targetRef: 'fixture-inviter', status: 'bound',
    actualBoundRef: 'fixture-inviter', inviteeStatus: 'bound',
  });
  assert.equal(result.autoTasks, true);
  assert.equal('gatewayKey' in result, false);
  assert.equal(JSON.stringify(result.registration).includes(jwt), false);
  assert.equal(JSON.stringify(result.registration).includes('gateway-secret'), false);

  const inviteCalls = calls.filter(call => call.url.pathname.startsWith('/platform-gateway/v1/activity/invite/'));
  assert.deepEqual(inviteCalls.map(call => call.url.pathname.split('/').at(-1)), [
    'ref', 'detail', 'bind', 'ref', 'detail', 'bind', 'detail',
  ]);
  assert.equal(inviteCalls.every(call => new Headers(call.headers).get('Authorization') === `Bearer ${jwt}`), true);
  const bindCalls = inviteCalls.filter(call => call.url.pathname.endsWith('/bind'));
  assert.deepEqual(bindCalls.map(call => call.body), [{ ref: 'fixture-inviter' }, { ref: 'fixture-inviter' }]);
  const sendCodeCalls = calls.filter(call => call.url.pathname === '/api/account/code/send_by_phone_v3');
  const phoneCodeCalls = calls.filter(call => call.url.pathname === '/api/account/v2/login/phone_code');
  assert.equal(sendCodeCalls.length, 1);
  assert.equal(phoneCodeCalls.length, 1);
  assert.equal(calls.some(call => call.url.pathname.endsWith('/api-keys')), false);
  const localResponses = [configJson, verifyJson, firstLoginJson, retainedStatus, loginJson];
  for (const value of localResponses) {
    const response = JSON.stringify(value);
    assert.equal(response.includes(jwt), false);
    assert.equal(response.includes('gateway-secret'), false);
    assert.equal(response.includes('human-ticket'), false);
    assert.equal(response.includes('human-randstr'), false);
    assert.equal(response.includes('012345'), false);
  }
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
  }
  const results = await Promise.all(callbacks);
  assert.deepEqual(results.map(result => result.accountId), ['13000000001', '13000000002']);
  assert.deepEqual(results.map(result => result.uid), ['1', '2']);
  assert.deepEqual(results.map(result => 'gatewayKey' in result), [false, false]);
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
