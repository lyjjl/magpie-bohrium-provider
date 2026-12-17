import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { startSiteVerificationRelay } from '../src/site-verification-relay.mjs';

test('网络异常交回原始异常，结果页区分本地网络状态与原站回执', async t => {
  const failure = new Error('upstream unavailable');
  const relay = await startSiteVerificationRelay({
    url: 'https://www.bohrium.com/native/sessions', method: 'POST',
    headers: { Authorization: 'Bearer private-token' }, body: '{}',
    fetch: async () => { throw failure; },
  });
  t.after(() => relay.close());
  const rejected = assert.rejects(relay.response, error => error === failure);
  const response = await fetch(relay.url);
  assert.equal(response.status, 502);
  await response.text();
  await rejected;
  const receipt = await (await fetch(relay.url)).text();
  assert.doesNotMatch(receipt, /原站 HTTP 502/u);
  assert.doesNotMatch(receipt, /private-token/u);
});

for (const accepted of [true, false]) for (const key of ['type__764', 'encode__1526']) {
  test(`${key} 原站${accepted ? '受理' : '继续校验'}回执采用实际响应，重载结果页保持单次提交`, async t => {
    const requests = [];
    const source = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const url = new URL(req.url, 'http://upstream.invalid');
      requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), body, headers: req.headers });
      if (url.pathname === '/bootstrap.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript' });
        res.end('window.bootstrapLoaded = true;');
      } else if (url.searchParams.has(key) && accepted) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"code":0,"data":{"sessionId":"owned-session"}}');
      } else {
        res.writeHead(url.searchParams.has(key) ? 405 : 200, {
          'Content-Type': 'text/html',
          'Set-Cookie': ['acw_tc=affinity; Domain=upstream.invalid; Secure; SameSite=None; HttpOnly', 'brmToken=keep-server-side; HttpOnly'],
        });
        res.end('<!doctype html><meta name="aliyun_waf_aa" content="fixture"><script src="/bootstrap.js"></script>');
      }
    });
    await new Promise(resolve => source.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => source.close(resolve)));
    const relay = await startSiteVerificationRelay({
      url: `http://127.0.0.1:${source.address().port}/native/sessions`,
      method: 'POST', headers: { Authorization: 'Bearer private-token', 'Content-Type': 'application/json' },
      body: '{"query":"approved first task"}',
    });
    t.after(() => relay.close());
    const initial = await fetch(relay.url);
    const initialBody = await initial.text();
    assert.match(initialBody, /aliyun_waf_aa/u);
    assert.doesNotMatch(initialBody, /private-token/u);
    assert.equal(initial.headers.getSetCookie().length, 1);
    assert.doesNotMatch(initial.headers.getSetCookie()[0], /Domain=|Secure|SameSite=None/iu);
    const script = await fetch(`${relay.url}bootstrap.js`);
    assert.equal(await script.text(), 'window.bootstrapLoaded = true;');
    assert.equal(requests.find(item => item.path === '/bootstrap.js').headers.authorization, undefined);
    const callback = `${relay.url}native/sessions?${key}=proof%2Ba%2Fb%3D%3D&alichlgref=local-ref&unrelated=discard`;
    const receipt = await fetch(callback, { headers: { Cookie: 'ssxmod_itna=browser-proof; otherLocalCookie=private-local' } });
    assert.doesNotMatch(await receipt.text(), /<script/u);
    const result = await relay.response;
    assert.equal(result.status, accepted ? 200 : 405);
    if (accepted) assert.deepEqual(await result.json(), { code: 0, data: { sessionId: 'owned-session' } });
    else assert.match(await result.text(), /aliyun_waf_aa/u);
    const forwarded = requests.find(item => item.query[key]);
    assert.deepEqual(forwarded.query, { [key]: 'proof+a/b==', alichlgref: 'local-ref' });
    assert.equal(forwarded.body, '{"query":"approved first task"}');
    assert.equal(forwarded.headers.authorization, 'Bearer private-token');
    assert.match(forwarded.headers.cookie, /acw_tc=affinity/u);
    assert.match(forwarded.headers.cookie, /ssxmod_itna=browser-proof/u);
    assert.doesNotMatch(forwarded.headers.cookie, /otherLocalCookie|brmToken/u);
    const before = requests.length;
    await (await fetch(callback)).text();
    await (await fetch(relay.url)).text();
    assert.equal(requests.length, before);
  });
}
