import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { BohriumGateway, toMagpieModels } from '../src/gateway.mjs';

const portalToken = 'fixture-portal-token';
const apiKey = 'fixture-gateway-key';
const agreements = [
  { key: 'payg_terms', version: '1.1' },
  { key: 'content_storage', version: '1.1' },
];

async function fixture(t, handler) {
  const failures = [];
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(error => {
      failures.push(error);
      res.statusCode = 500;
      res.end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, failures };
}

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

async function bodyOf(req) {
  let body = '';
  for await (const part of req) body += part;
  return body;
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('account catalog uses portal JWT while the portal config stays unauthenticated', async t => {
  const calls = [];
  const server = await fixture(t, async (req, res) => {
    calls.push({ url: req.url, token: req.headers['x-bohrium-token'], authorization: req.headers.authorization });
    if (req.url === '/portal-config') return json(res, 200, { payg_agreements: agreements });
    if (req.url === '/portal-api/overview') return json(res, 200, { user_id: 'user-1' });
    if (req.url === '/portal-api/models') return json(res, 200, { data: [{ id: 'model-a', protocols: ['responses'] }] });
    throw new Error(`unexpected ${req.url}`);
  });
  const gateway = new BohriumGateway({ token: portalToken, portalUrl: server.baseUrl });

  assert.deepEqual(await gateway.config(), { payg_agreements: agreements });
  assert.deepEqual(await gateway.overview(), { user_id: 'user-1' });
  assert.deepEqual(await gateway.models(), [{ id: 'model-a', protocols: ['responses'] }]);
  assert.deepEqual(calls, [
    { url: '/portal-config', token: undefined, authorization: undefined },
    { url: '/portal-api/overview', token: portalToken, authorization: undefined },
    { url: '/portal-api/models', token: portalToken, authorization: undefined },
  ]);
  assert.deepEqual(server.failures, []);
});

test('API-only model discovery uses the inference key and never calls portal auth', async t => {
  const calls = [];
  const rawModels = [
    { id: 'responses-model', protocols: ['responses', 'chat'], gateway: { schema_version: 1, capabilities: { tool_call: true }, limits: { context_window_tokens: 64000, max_output_tokens: 8192 }, modalities: { input: ['text', 'image'], output: ['text'] }, reasoning: { supported: true, effort: { levels: ['low', 'high'] } } }, lifecycle: 'active' },
    { id: 'chat-model', protocols: ['chat'], gateway: { schema_version: 1, capabilities: { tool_call: false }, limits: { context_window_tokens: 32768, max_output_tokens: 4096 }, modalities: { input: ['text'], output: ['text'] }, reasoning: { supported: false } }, lifecycle: 'active' },
    { id: 'messages-model', protocols: ['messages'], gateway: { schema_version: 1, capabilities: { tool_call: true }, limits: { context_window_tokens: 128000, max_output_tokens: 16000 }, modalities: { input: ['text'], output: ['text'] }, reasoning: { supported: true } }, lifecycle: 'active' },
    { id: 'image-model', protocols: ['images'], gateway: { schema_version: 1, modalities: { output: ['image'] } }, lifecycle: 'active' },
    { id: 'unknown-model' },
  ];
  const server = await fixture(t, async (req, res) => {
    calls.push({ url: req.url, authorization: req.headers.authorization, token: req.headers['x-bohrium-token'] });
    json(res, 200, { object: 'list', data: rawModels });
  });
  const gateway = new BohriumGateway({ key: apiKey, baseUrl: `${server.baseUrl}/openapi/model-gateway/v1` });

  assert.deepEqual(await gateway.models(), rawModels);
  assert.deepEqual(calls, [{
    url: '/openapi/model-gateway/v1/models',
    authorization: `Bearer ${apiKey}`,
    token: undefined,
  }]);
  assert.deepEqual(server.failures, []);
});


test('account model discovery prefers the API-key catalog with gateway capabilities', async t => {
  const calls = [];
  const model = { id: 'account-model', protocols: ['responses'], gateway: { capabilities: { tool_call: true }, limits: { context_window_tokens: 1000000, max_output_tokens: 384000 }, modalities: { input: ['text', 'image'] }, reasoning: { supported: true } } };
  const server = await fixture(t, async (req, res) => {
    calls.push(req.url);
    if (req.url === '/openapi/model-gateway/v1/models') return json(res, 200, { data: [model] });
    throw new Error(`unexpected ${req.url}`);
  });
  const gateway = new BohriumGateway({ token: portalToken, key: apiKey, portalUrl: server.baseUrl, baseUrl: `${server.baseUrl}/openapi/model-gateway/v1` });

  assert.deepEqual(await gateway.models(), [model]);
  assert.deepEqual(calls, ['/openapi/model-gateway/v1/models']);
  assert.deepEqual(server.failures, []);
});

test('Request input keeps its method, abort signal and body when forwarded', async t => {
  const requestStarted = deferred();
  const received = deferred();
  const server = await fixture(t, async (req, res) => {
    requestStarted.resolve();
    received.resolve({ method: req.method, body: await bodyOf(req), marker: req.headers['x-request'] });
    res.end('ok');
  });
  const controller = new AbortController();
  const body = JSON.stringify({ model: 'responses-model', input: 'hello' });
  const request = new Request(`${server.baseUrl}/openapi/model-gateway/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-request': 'kept' }, body, signal: controller.signal,
  });
  const gateway = new BohriumGateway({ key: apiKey, baseUrl: `${server.baseUrl}/openapi/model-gateway/v1` });
  const response = await gateway.fetch(request);
  assert.equal(await response.text(), 'ok');
  await requestStarted.promise;
  assert.deepEqual(await received.promise, { method: 'POST', body, marker: 'kept' });
  assert.equal(request.signal.aborted, false);
  assert.deepEqual(server.failures, []);
});

test('invalid API credentials preserve upstream detail and signal expired sign-in', async t => {
  const detail = { error: { code: 'invalid_api_key', message: 'API key validation failed', type: 'authentication_error' } };
  const server = await fixture(t, async (_req, res) => json(res, 401, detail));
  const gateway = new BohriumGateway({ key: apiKey, baseUrl: `${server.baseUrl}/openapi/model-gateway/v1` });
  await assert.rejects(gateway.models(), error => error.status === 401 && error.code === 'invalid_api_key' && error.signIn === 'expired' && assert.deepEqual(error.response, detail) === undefined);
  assert.deepEqual(server.failures, []);
});

test('API-key reuse reveals only the exact plugin-owned Magpie key', async t => {
  const calls = [];
  const server = await fixture(t, async (req, res) => {
    calls.push({ method: req.method, url: req.url, body: await bodyOf(req) });
    if (req.url === '/portal-config') return json(res, 200, { payg_agreements: agreements });
    if (req.url === '/portal-api/api-keys') return json(res, 200, { data: [
      { id: 'unrelated', name: 'Personal' },
      { id: 'owned-key', name: 'Magpie', payment_method: 'photon_only' },
    ] });
    if (req.url === '/portal-api/api-keys/owned-key/reveal') return json(res, 200, { key: 'fixture-revealed-key' });
    throw new Error(`unexpected ${req.method} ${req.url}`);
  });
  const gateway = new BohriumGateway({ token: portalToken, portalUrl: server.baseUrl });

  assert.deepEqual(await gateway.ensureKey(), {
    key: 'fixture-revealed-key', id: 'owned-key', name: 'Magpie',
  });
  assert.deepEqual(calls, [
    { method: 'GET', url: '/portal-config', body: '' },
    { method: 'GET', url: '/portal-api/api-keys', body: '' },
    { method: 'POST', url: '/portal-api/api-keys/owned-key/reveal', body: '{}' },
  ]);
  assert.deepEqual(server.failures, []);
});

test('a Magpie key with a different payment method is not reused', async t => {
  const server = await fixture(t, async (req, res) => {
    if (req.url === '/portal-config') return json(res, 200, { payg_agreements: agreements });
    if (req.url === '/portal-api/api-keys') return json(res, 200, { data: [{ id: 'owned-key', name: 'Magpie', payment_method: 'balance_only' }] });
    throw new Error(`unexpected ${req.method} ${req.url}`);
  });
  const gateway = new BohriumGateway({ token: portalToken, portalUrl: server.baseUrl });
  await assert.rejects(gateway.ensureKey(), /balance_only.*choose that method/i);
  assert.deepEqual(server.failures, []);
});

test('key creation requires current agreement versions and defaults to photon_only', async t => {
  const calls = [];
  const server = await fixture(t, async (req, res) => {
    const body = await bodyOf(req);
    calls.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : undefined });
    if (req.url === '/portal-config') return json(res, 200, { payg_agreements: agreements });
    if (req.url === '/portal-api/api-keys' && req.method === 'GET') return json(res, 200, { data: [] });
    if (req.url === '/portal-api/api-keys' && req.method === 'POST') return json(res, 201, { key: 'fixture-created-key', id: 'created-key', name: 'Magpie' });
    throw new Error(`unexpected ${req.method} ${req.url}`);
  });
  const gateway = new BohriumGateway({ token: portalToken, portalUrl: server.baseUrl });

  assert.deepEqual(await gateway.ensureKey({ agreements: [agreements[1], agreements[0]] }), {
    key: 'fixture-created-key', id: 'created-key', name: 'Magpie',
  });
  assert.deepEqual(calls.at(-1), {
    method: 'POST',
    url: '/portal-api/api-keys',
    body: { name: 'Magpie', payment_method: 'photon_only', agreements },
  });
  assert.deepEqual(server.failures, []);
});

test('missing or stale consent never creates a key', async t => {
  for (const consent of [
    [],
    [{ key: 'payg_terms', version: '1.0' }, agreements[1]],
    [agreements[0], agreements[0]],
  ]) {
    const writes = [];
    const server = await fixture(t, async (req, res) => {
      if (req.url === '/portal-config') return json(res, 200, { payg_agreements: agreements });
      if (req.url === '/portal-api/api-keys' && req.method === 'GET') return json(res, 200, { data: [] });
      writes.push(req.url);
      json(res, 201, { key: 'unexpected-key', id: 'unexpected-id' });
    });
    const gateway = new BohriumGateway({ token: portalToken, portalUrl: server.baseUrl });

    await assert.rejects(gateway.ensureKey({ agreements: consent }), /current payg agreements/i);
    assert.deepEqual(writes, []);
    assert.deepEqual(server.failures, []);
  }
});


test('empty current agreements allow agreement-free key creation', async t => {
  const server = await fixture(t, async (req, res) => {
    if (req.url === '/portal-config') return json(res, 200, { payg_agreements: [] });
    if (req.url === '/portal-api/api-keys' && req.method === 'GET') return json(res, 200, { data: [] });
    if (req.url === '/portal-api/api-keys' && req.method === 'POST') {
      assert.deepEqual(JSON.parse(await bodyOf(req)), { name: 'Magpie', payment_method: 'photon_only', agreements: [] });
      return json(res, 201, { id: 'key-1', key: 'fixture-key', name: 'Magpie' });
    }
    throw new Error(`unexpected ${req.method} ${req.url}`);
  });
  const gateway = new BohriumGateway({ token: portalToken, portalUrl: server.baseUrl });
  assert.equal((await gateway.ensureKey()).key, 'fixture-key');
  assert.deepEqual(server.failures, []);
});
test('catalog mapping prefers Responses and excludes undeclared non-chat capabilities', () => {
  const models = toMagpieModels([
    { id: 'responses-model', display_name: 'Responses model', protocols: ['chat', 'responses'], gateway: { limits: { context_window_tokens: 64000, max_output_tokens: 8192 }, capabilities: { tool_call: true }, modalities: { input: ['text', 'image'] }, reasoning: { supported: true, effort: { levels: ['low', 'high'] } } } },
    { id: 'chat-model', display_name: 'Chat model', protocols: ['chat'], gateway: { limits: { context_window_tokens: 32768, max_output_tokens: 4096 }, capabilities: { tool_call: false }, modalities: { input: ['text'] }, reasoning: { supported: false } } },
    { id: 'messages-model', display_name: 'Messages model', protocols: ['messages'], gateway: { limits: { context_window_tokens: 128000, max_output_tokens: 16000 }, capabilities: { tool_call: true }, modalities: { input: ['text'] }, reasoning: { supported: true } } },
    { id: 'image-model', display_name: 'Image model', protocols: ['images'] },
    { id: 'embedding-model', display_name: 'Embedding model', protocols: ['embeddings'] },
    { id: 'unknown-model' },
  ], { baseUrl: 'https://gateway.example/v1/' });

  assert.deepEqual(Object.keys(models), ['responses-model', 'chat-model', 'messages-model']);
  assert.deepEqual(models['responses-model'], {
    id: 'responses-model',
    name: 'Responses model',
    api: { id: 'responses-model', url: 'https://gateway.example/v1', npm: '@ai-sdk/openai' },
    limit: { context: 64000, output: 8192 },
    capabilities: { reasoning: true, toolcall: true, attachment: true, input: { text: true, image: true } },
    variants: { low: {}, high: {} },
  });
  assert.equal(models['chat-model'].api.npm, '@ai-sdk/openai-compatible');
  assert.deepEqual(models['chat-model'].capabilities, {
    reasoning: false, toolcall: false, attachment: false, input: { text: true },
  });
  assert.equal(models['messages-model'].api.npm, '@ai-sdk/anthropic');
  assert.deepEqual(models['messages-model'].limit, { context: 128000, output: 16000 });
  assert.deepEqual(models['messages-model'].capabilities, {
    reasoning: true, toolcall: true, attachment: false, input: { text: true },
  });
});

test('Responses forwarding preserves function-tool history and fragmented SSE bytes', async t => {
  const requestPayload = {
    model: 'responses-model',
    previous_response_id: 'resp_previous',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue.' }] },
      { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' },
      { type: 'function_call_output', call_id: 'call_1', output: '{"items":[1]}' },
    ],
    tools: [
      { type: 'function', name: 'lookup', description: 'Search records', parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false }, strict: true },
      { type: 'custom', name: 'apply_patch', description: 'Produce a patch.' },
    ],
    stream: true,
  };
  const originalBody = JSON.stringify(requestPayload);
  const received = deferred();
  const server = await fixture(t, async (req, res) => {
    received.resolve({
      url: req.url,
      authorization: req.headers.authorization,
      contentType: req.headers['content-type'],
      body: await bodyOf(req),
    });
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write('data: {"type":"response.output_text.del');
    await new Promise(resolve => setTimeout(resolve, 5));
    res.end('ta","delta":"hello"}\n\n');
  });
  const gateway = new BohriumGateway({ key: apiKey, baseUrl: `${server.baseUrl}/openapi/model-gateway/v1` });

  const response = await gateway.fetch(`${server.baseUrl}/openapi/model-gateway/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-caller': 'preserved' },
    body: originalBody,
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(await response.text(), 'data: {"type":"response.output_text.delta","delta":"hello"}\n\n');
  assert.deepEqual(await received.promise, {
    url: '/openapi/model-gateway/v1/responses',
    authorization: `Bearer ${apiKey}`,
    contentType: 'application/json',
    body: originalBody,
  });
  assert.deepEqual(server.failures, []);
});

test('hosted Responses tools are rejected before reaching the gateway', async t => {
  const upstreamCalls = [];
  const server = await fixture(t, async (req, res) => {
    upstreamCalls.push(req.url);
    json(res, 200, { ok: true });
  });
  const gateway = new BohriumGateway({ key: apiKey, baseUrl: `${server.baseUrl}/openapi/model-gateway/v1` });

  for (const tool of [
    { type: 'code_interpreter' },
    { type: 'file_search' },
    { type: 'web_search_preview' },
    { type: 'mcp', server_url: 'https://tools.example/mcp', server_label: 'tools' },
    { type: 'shell', environment: { type: 'container_auto' } },
    { type: 'shell', environment: { type: 'container_reference', container_id: 'container-1' } },
  ]) {
    const response = await gateway.fetch(`${server.baseUrl}/openapi/model-gateway/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'responses-model', tools: [tool] }),
    });
    assert.equal(response.status, 400);
    assert.equal(response.headers.get('content-type'), 'application/json');
    const error = await response.json();
    assert.equal(error.error.type, 'invalid_request_error');
    assert.equal(error.error.code, 'unsupported_tool_type');
    assert.equal(error.error.param, 'tools[0].type');
    assert.match(error.error.message, new RegExp(tool.type));
    assert.match(error.error.message, /function|custom/i);
  }
  const request = new Request(`${server.baseUrl}/openapi/model-gateway/v1/responses?stream=1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-request': 'kept' },
    body: JSON.stringify({ model: 'responses-model', tools: [{ type: 'code_interpreter' }] }),
  });
  const requestResponse = await gateway.fetch(request);
  assert.equal(requestResponse.status, 400);
  assert.equal((await requestResponse.json()).error.param, 'tools[0].type');
  assert.deepEqual(upstreamCalls, []);
  assert.deepEqual(server.failures, []);
});


test('client-executed local shell and function history are forwarded unmodified', async t => {
  const requestPayload = {
    model: 'responses-model',
    input: [
      { type: 'shell_call', call_id: 'shell_1', action: { commands: ['pwd'] } },
      { type: 'shell_call_output', call_id: 'shell_1', stdout: '/workspace', stderr: '', outcome: { type: 'exit', exit_code: 0 } },
      { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' },
      { type: 'function_call_output', call_id: 'call_1', output: '{"items":[1]}' },
    ],
    tools: [
      { type: 'shell', environment: { type: 'local' } },
      { type: 'computer_use_preview' },
      { type: 'tool_search', execution: 'client', description: 'Find local tools', parameters: { type: 'object', properties: { goal: { type: 'string' } } } },
      { type: 'function', name: 'lookup', parameters: { type: 'object', properties: { q: { type: 'string' } } }, strict: true },
      { type: 'custom', name: 'apply_patch', description: 'Produce a patch.' },
    ],
    tool_choice: 'auto',
  };
  const expectedBody = JSON.stringify(requestPayload);
  const received = deferred();
  const server = await fixture(t, async (req, res) => {
    received.resolve(await bodyOf(req));
    json(res, 200, { id: 'resp_fixture', output: [] });
  });
  const gateway = new BohriumGateway({ key: apiKey, baseUrl: `${server.baseUrl}/openapi/model-gateway/v1` });

  await gateway.fetch(`${server.baseUrl}/openapi/model-gateway/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: expectedBody,
  });
  assert.equal(await received.promise, expectedBody);
  assert.deepEqual(server.failures, []);
});

test('non-model endpoints such as chat and query-events never reach the server', async t => {
  const upstreamCalls = [];
  const server = await fixture(t, async (req, res) => {
    upstreamCalls.push(req.url);
    json(res, 200, { ok: true });
  });
  const gateway = new BohriumGateway({ key: apiKey, baseUrl: `${server.baseUrl}/openapi/model-gateway/v1` });

  for (const path of ['/api/v1/chat', '/api/v1/query-events']) {
    const response = await gateway.fetch(`${server.baseUrl}${path}`, { method: 'POST', body: '{}' });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.type, 'invalid_request_error');
  }
  assert.deepEqual(upstreamCalls, []);
  assert.deepEqual(server.failures, []);
});

test('inference AbortSignal cancels the pending HTTP request', async t => {
  const requestStarted = deferred();
  const connectionClosed = deferred();
  const server = await fixture(t, async (_req, res) => {
    requestStarted.resolve();
    res.once('close', connectionClosed.resolve);
  });
  const gateway = new BohriumGateway({ key: apiKey, baseUrl: `${server.baseUrl}/openapi/model-gateway/v1` });
  const controller = new AbortController();
  const pending = gateway.fetch(`${server.baseUrl}/openapi/model-gateway/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    signal: controller.signal,
  });

  await requestStarted.promise;
  controller.abort();
  await assert.rejects(pending, error => error.name === 'AbortError');
  await connectionClosed.promise;
  assert.deepEqual(server.failures, []);
});

test('portal authentication errors preserve server detail and mark the session expired', async t => {
  const detail = { error: { code: 'invalid_api_key', message: 'portal token has expired', type: 'authentication_error' } };
  const server = await fixture(t, async (_req, res) => json(res, 401, detail));
  const gateway = new BohriumGateway({ token: portalToken, portalUrl: server.baseUrl });

  await assert.rejects(gateway.overview(), error => {
    assert.equal(error.status, 401);
    assert.equal(error.code, 'invalid_api_key');
    assert.equal(error.signIn, 'expired');
    assert.match(error.message, /portal token has expired/);
    assert.deepEqual(error.response, detail);
    return true;
  });
  assert.deepEqual(server.failures, []);
});
