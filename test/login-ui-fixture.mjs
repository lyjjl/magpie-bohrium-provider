import assert from 'node:assert/strict';
import { beginAccountLogin } from '../src/plugin-login.mjs';

const controller = new AbortController();
const token = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ userId: '42', exp: 4102444800 })).toString('base64url')}.fixture`;
const agreements = [
  { key: 'payg_terms', title: '模型服务协议', version: '1.1', url: '/agreement-token' },
  { key: 'content_storage', title: '数据授权使用协议', version: '1.1', url: '/agreement-data-token' },
];
let keyCreated = false;
const fixtureFetch = async (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const body = init.body ? JSON.parse(init.body) : undefined;
  if (url.pathname === '/api/captcha/encrypt_appid') return Response.json({ code: 0, data: { signAppIdStr: 'fixture-signed-app-id' } });
  if (url.pathname === '/api/account/code/send_by_phone_v3') return Response.json({ code: 0, data: { accepted: true } });
  if (url.pathname === '/api/account/v2/login/phone_code') {
    assert.equal(body.phoneCode, '012345');
    return Response.json({ code: 0, data: { token } });
  }
  if (url.pathname === '/api/v1/auth/me') return Response.json({ userId: '42', phone: '13000000000' });
  if (url.pathname === '/portal-config') return Response.json({ payg_agreements: agreements });
  if (url.pathname === '/portal-api/api-keys' && !init.body) return Response.json({ data: [] });
  if (url.pathname === '/portal-api/api-keys' && init.method === 'POST') {
    assert.equal(body.name, 'Magpie');
    assert.equal(body.payment_method, 'photon_only');
    assert.deepEqual(body.agreements, agreements.map(({ key, version }) => ({ key, version })));
    keyCreated = true;
    return Response.json({ id: 'fixture-magpie-key-id', name: 'Magpie', key: 'fixture-server-only-key' });
  }
  throw new Error(`Fixture route not found: ${url.pathname}`);
};
const login = await beginAccountLogin({
  phone: '13000000000', platformUrl: 'https://platform.example.invalid',
  apiBaseUrl: 'https://agent.example.invalid', portalUrl: 'https://portal.example.invalid',
  fetch: fixtureFetch, signal: controller.signal,
});
console.log(`UI_PROOF_URL=${login.url}`);
process.once('SIGTERM', () => controller.abort(new Error('Fixture stopped')));
try {
  const result = await login.callback();
  assert.equal(result.type, 'success');
  assert.equal(result.uid, '42');
  assert.equal(result.gatewayKey, 'fixture-server-only-key');
  assert.equal(keyCreated, true);
  console.log('UI_PROOF_SUCCESS=account-login-and-photon-key');
} catch (error) {
  if (!controller.signal.aborted) throw error;
}
