import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BohriumClient, login, loadClient } from '../src/auth.mjs';

async function fixture(t, handler) {
  const dir = await mkdtemp(join(tmpdir(), 'scix-auth-'));
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    res.setHeader('Content-Type', 'application/json');
    await handler(req, res, body ? JSON.parse(body) : undefined);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { platformUrl: base, apiBaseUrl: base, file: join(dir, 'session.json') };
}

const phone = '13000000000';
const user = { userId: '42', email: 'test@example.invalid' };

test('取得当前 Web 验证器的加密应用标识', async t => {
  const options = await fixture(t, async (req, res, body) => {
    assert.equal(req.url, '/api/captcha/encrypt_appid');
    assert.deepEqual(body, { captchaAppId: 194611140 });
    res.end(JSON.stringify({ code: 0, data: { signAppIdStr: 'provider-signed-id' } }));
  });
  assert.deepEqual(await new BohriumClient(options).getCaptchaConfig(), {
    captchaAppId: 194611140, signAppIdStr: 'provider-signed-id',
  });
});

test('按桌面协议发码并保留显式的人机验证凭据', async t => {
  const options = await fixture(t, async (req, res, body) => {
    assert.equal(req.url, '/api/account/code/send_by_phone_v3');
    assert.deepEqual(body, {
      phone: `+86${phone}`,
      channel: 'scix-desktop',
      sceneType: 2,
      tokenKey: '',
      Version: 'v2',
      captchaSceneId: '1cg9xwt4',
      businessLine: 'bohrium',
      ticket: 'user-verified-ticket',
      randStr: 'user-verified-randstr',
      captchaAppId: 194611140,
    });
    res.end(JSON.stringify({ code: 0, data: { accepted: true } }));
  });
  const client = new BohriumClient(options);
  assert.deepEqual(await client.sendCode(phone, {
    ticket: 'user-verified-ticket',
    randStr: 'user-verified-randstr',
    captchaAppId: 194611140,
  }), { accepted: true });
});

test('发码业务拒绝时返回服务端状态', async t => {
  const options = await fixture(t, async (req, res, body) => {
    assert.equal(req.url, '/api/account/code/send_by_phone_v3');
    assert.equal(body.captchaAppId, 194611140);
    res.end(JSON.stringify({ code: 180026, error: { msg: 'rate limited' } }));
  });
  await assert.rejects(new BohriumClient(options).sendCode(phone), { code: 180026 });
});

test('短信登录采用桌面字段，验证身份后保存并可重新加载', async t => {
  const requests = [];
  const options = await fixture(t, async (req, res, body) => {
    requests.push(req.url);
    if (req.url === '/api/account/v2/login/phone_code') {
      assert.equal(body.phone, `+86${phone}`);
      assert.equal(body.phoneCode, '012345');
      assert.equal(body.channel, 'scix-desktop');
      assert.equal(body.businessLine, 'bohrium');
      assert.equal(body.autoRegist, true);
      assert.equal(body.sceneType, 2);
      assert.equal(body.isOversea, false);
      assert.equal(body.bizCode, '');
      assert.equal(body.refer.webSearchEngine, 'direct');
      assert.equal(req.headers.authorization, undefined);
      res.end(JSON.stringify({ code: 0, data: { token: 'issued-token' } }));
      return;
    }
    assert.equal(req.url, '/api/v1/auth/me');
    assert.equal(req.headers.authorization, 'Bearer issued-token');
    res.end(JSON.stringify(user));
  });
  const session = await login(phone, '012345', options);
  assert.equal(session.token, 'issued-token');
  assert.deepEqual(session.user, user);
  assert.deepEqual(JSON.parse(await readFile(options.file, 'utf8')), session);
  const restored = await loadClient(options);
  assert.deepEqual(await restored.getCurrentUser(), user);
  assert.deepEqual(requests, ['/api/account/v2/login/phone_code', '/api/v1/auth/me', '/api/v1/auth/me']);
});

test('业务拒绝保留已存会话，且不查询身份', async t => {
  const options = await fixture(t, async (req, res, body) => {
    assert.equal(req.url, '/api/account/v2/login/phone_code');
    assert.equal(body.phone, '+441234567890');
    res.end(JSON.stringify({ code: 180014, error: { msg: 'invalid code' } }));
  });
  await writeFile(options.file, 'previous-session');
  await assert.rejects(login('+441234567890', '000000', options), { code: 180014 });
  assert.equal(await readFile(options.file, 'utf8'), 'previous-session');
});

test('身份查询拒绝时，保留内存和磁盘中的旧会话', async t => {
  const options = await fixture(t, async (req, res) => {
    if (req.url === '/api/account/v2/login/phone_code') {
      res.end(JSON.stringify({ code: 0, data: { token: 'unverified-token' } }));
      return;
    }
    res.statusCode = 401;
    res.end(JSON.stringify({ message: 'unauthorized' }));
  });
  const client = new BohriumClient({ ...options, token: 'previous-token' });
  await assert.rejects(client.loginWithCode(phone, '123456'), { status: 401 });
  assert.equal(client.token, 'previous-token');
  await writeFile(options.file, 'previous-session');
  await assert.rejects(login(phone, '123456', options), { status: 401 });
  assert.equal(await readFile(options.file, 'utf8'), 'previous-session');
});

test('登录响应缺少令牌时，保留原会话且不发出身份请求', async t => {
  const options = await fixture(t, async (req, res) => {
    assert.equal(req.url, '/api/account/v2/login/phone_code');
    res.end(JSON.stringify({ code: 0, data: {} }));
  });
  await writeFile(options.file, 'previous-session');
  await assert.rejects(login(phone, '123456', options), /data.token/);
  assert.equal(await readFile(options.file, 'utf8'), 'previous-session');
});
