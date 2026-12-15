import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startCaptchaServer } from '../src/captcha-server.mjs';

const agreements = [
  { key: 'payg_terms', title: '按量付费协议', version: '1.1', url: 'https://coding-plan.dp.tech/terms' },
  { key: 'content_storage', title: '内容存储协议', version: '1.1', url: 'https://coding-plan.dp.tech/storage' },
];

async function bridge(t, sendCode, completeLogin) {
  const result = await startCaptchaServer({
    phone: '13000000000',
    completeLogin,
    client: {
      getCaptchaConfig: async () => ({ captchaAppId: 194611140, signAppIdStr: 'signed-app-id' }),
      sendCode,
    },
  });
  t.after(() => result.close());
  return result;
}

function verify(server, body, origin = server.url) {
  return fetch(`${server.url}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const proof = { ret: 0, ticket: 'human-ticket', randstr: 'human-randstr' };

function submitCode(server, code, origin = server.url) {
  return fetch(`${server.url}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ code }),
  });
}

test('HTTP 验证码登录合并重复提交，返回用户资料且保留令牌在进程内', async t => {
  let logins = 0;
  const session = { token: 'private-token', user: { userId: '42' } };
  const server = await bridge(t, async () => {}, async code => {
    logins++;
    assert.equal(code, '012345');
    return session;
  });
  const responses = await Promise.all([submitCode(server, '012345'), submitCode(server, '012345')]);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { authenticated: true, user: session.user });
  }
  assert.equal(await server.authenticated, session);
  assert.equal(logins, 1);
  assert.equal((await (await fetch(`${server.url}/status`)).json()).authenticated, true);
});

test('登录拒绝保留手动重提入口，格式异常和跨站请求保持零次登录', async t => {
  let logins = 0;
  const server = await bridge(t, async () => {}, async code => {
    logins++;
    if (code === '000000') throw new Error('invalid SMS code');
    return { token: 'private-token', user: { userId: '42' } };
  });
  assert.equal((await submitCode(server, '123')).status, 400);
  assert.equal((await submitCode(server, '123456', 'https://example.invalid')).status, 403);
  assert.equal(logins, 0);
  const denied = await submitCode(server, '000000');
  assert.equal(denied.status, 502);
  assert.equal((await denied.json()).message, 'invalid SMS code');
  assert.equal((await submitCode(server, '123456')).status, 200);
  await server.authenticated;
  assert.equal(logins, 2);
});

test('配置仅向本地页面交付公开注册链接并保持账户凭据在服务端', async t => {
  const registrationUrl = 'https://www.bohrium.com/bohrscience/invite?activityId=2&ref=invite-ref';
  const session = {
    token: 'private-token',
    gatewayKey: 'private-gateway-key',
    user: { userId: '42' },
  };
  const server = await startCaptchaServer({
    phone: '13000000000',
    registrationUrl,
    completeLogin: async () => session,
    client: {
      getCaptchaConfig: async () => ({ captchaAppId: 194611140, signAppIdStr: 'signed-app-id' }),
      sendCode: async () => {},
    },
  });
  t.after(() => server.close());

  const config = await (await fetch(`${server.url}/config`)).json();
  assert.equal(config.registrationUrl, registrationUrl);
  assert.equal(JSON.stringify(config).includes('private-token'), false);
  assert.equal(JSON.stringify(config).includes('private-gateway-key'), false);

  const login = await (await submitCode(server, '012345')).json();
  assert.deepEqual(login, { authenticated: true, user: session.user });
  const status = await (await fetch(`${server.url}/status`)).json();
  assert.deepEqual(status, { codeSent: false, authenticated: true });
  assert.equal(JSON.stringify(status).includes(registrationUrl), false);
  await server.authenticated;
});

test('官方回调把票据交给发码协议，重复回调共用一次发码', async t => {
  let sends = 0;
  const server = await bridge(t, async (phone, value) => {
    sends++;
    assert.equal(phone, '13000000000');
    assert.deepEqual(value, { ticket: 'human-ticket', randStr: 'human-randstr' });
  });
  const config = await (await fetch(`${server.url}/config`)).json();
  assert.equal(config.signAppIdStr, 'signed-app-id');
  const responses = await Promise.all([verify(server, proof), verify(server, proof)]);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { accepted: true });
  }
  await server.sent;
  assert.equal(sends, 1);
});

test('验证取消、空票据、无效 JSON 和跨站提交保持零次发码', async t => {
  let sends = 0;
  const server = await bridge(t, async () => { sends++; });
  for (const body of [{ ret: 2 }, { ...proof, ticket: '' }, { ...proof, errorCode: 1 }, '{']) {
    assert.equal((await verify(server, body)).status, 400);
  }
  assert.equal((await verify(server, proof, 'https://example.invalid')).status, 403);
  assert.equal(sends, 0);
});

test('账户模式仅交付协议并在用户同意后完成登录，错误短信码仍可重试', async t => {
  let logins = 0;
  let setups = 0;
  const account = { token: 'jwt-secret', user: { userId: '42' } };
  const server = await startCaptchaServer({
    phone: '13000000000',
    requireSetup: true,
    getAgreements: async () => agreements,
    completeSetup: async (session, accepted) => {
      setups++;
      assert.equal(session, account);
      assert.deepEqual(accepted, agreements);
      return { ...session, gatewayKey: 'gateway-secret' };
    },
    completeLogin: async code => {
      logins++;
      if (code === '000000') throw new Error('invalid SMS code');
      return account;
    },
    client: {
      getCaptchaConfig: async () => ({ captchaAppId: 194611140, signAppIdStr: 'signed-app-id' }),
      sendCode: async () => {},
    },
  });
  t.after(() => server.close());

  const failed = await submitCode(server, '000000');
  assert.equal(failed.status, 502);
  const login = await submitCode(server, '012345');
  assert.deepEqual(await login.json(), { authenticated: true, agreements });
  assert.equal(logins, 2);
  assert.equal(setups, 0);

  const result = await fetch(`${server.url}/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: server.url },
    body: JSON.stringify({ agreements: agreements.map(({ key, version }) => ({ key, version })) }),
  });
  assert.deepEqual(await result.json(), { configured: true });
  assert.equal(setups, 1);
  const completed = await server.authenticated;
  assert.equal(completed.token, 'jwt-secret');
  assert.equal(completed.gatewayKey, 'gateway-secret');
});

test('账户模式对过期协议要求重新同意，浏览器响应不含账户凭据', async t => {
  let current = agreements;
  const server = await startCaptchaServer({
    phone: '13000000000',
    requireSetup: true,
    getAgreements: async () => current,
    completeSetup: async session => session,
    completeLogin: async () => ({ token: 'jwt-secret', user: { userId: '42' } }),
    client: { getCaptchaConfig: async () => ({}), sendCode: async () => {} },
  });
  t.after(() => server.close());
  const login = await (await submitCode(server, '012345')).json();
  assert.equal(JSON.stringify(login).includes('jwt-secret'), false);
  current = [{ ...agreements[0], version: '2.0' }, agreements[1]];
  const stale = await fetch(`${server.url}/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: server.url },
    body: JSON.stringify({ agreements: agreements.map(({ key, version }) => ({ key, version })) }),
  });
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { message: '协议版本已更新，请重新阅读并同意', agreements: current });
});

test('发码拒绝会返回页面，新的人工验证结果可重新提交', async t => {
  let sends = 0;
  const server = await bridge(t, async () => {
    if (++sends === 1) throw new Error('provider denied');
  });
  const first = await verify(server, proof);
  assert.equal(first.status, 502);
  assert.equal((await first.json()).message, 'provider denied');
  const second = await verify(server, { ...proof, ticket: 'new-human-ticket' });
  assert.equal(second.status, 200);
  await server.sent;
  assert.equal(sends, 2);
});
