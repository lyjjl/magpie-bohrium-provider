import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startSiteVerificationPreview } from '../src/site-verification-preview.mjs';

for (const key of ['type__764', 'encode__1526']) {
test(`收取 ${key} 后交付结果页，原始页面和脚本保持同源可用`, async t => {
  const preview = await startSiteVerificationPreview({
    html: '<!doctype html><script src="/challenge.js"></script>',
    bootstrap: 'window.challengeLoaded = true;',
    bootstrapPath: '/challenge.js',
  });
  t.after(() => preview.close());
  const original = await fetch(`${preview.url}?preview=1`);
  assert.equal(await original.text(), '<!doctype html><script src="/challenge.js"></script>');
  const script = await fetch(`${preview.url}challenge.js`);
  assert.match(script.headers.get('content-type'), /javascript/u);
  assert.equal(await script.text(), 'window.challengeLoaded = true;');
  const response = await fetch(`${preview.url}?alichlgref=https%3A%2F%2Fwww.bohrium.com%2F&${key}=proof%2Ba%2Fb%3D%3D&unrelated=discard`);
  assert.deepEqual(preview.parameters, { alichlgref: 'https://www.bohrium.com/', [key]: 'proof+a/b==' });
  const receipt = await response.text();
  assert.doesNotMatch(receipt, /<script/u);
  assert.match(receipt, /href="\/"/u);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});
}
