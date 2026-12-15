import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { BohriumTasks } from '../src/tasks.mjs';

const readerEntryId = '11111111-1111-4111-8111-111111111111';
const exampleCaseId = 'materials-project-case';
const taskKeys = [
  'bohrium_science_space_web',
  'bohrium_science_space_client',
  'bohrium_literature_reading',
  'bohrium_academic_writing',
  'bohrium_science_space_app',
];

async function fixture(t, options = {}) {
  const statuses = new Map(taskKeys.map(key => [key, -1]));
  const createdSessions = new Set();
  const acceptedQueries = new Map();
  const deletedSessions = [];
  const unrelatedSessions = new Set(['user-session']);
  const requests = [];
  const tasks = taskKeys.map((taskKey, index) => ({
    taskKey,
    titleZh: `任务 ${index}`,
    rewardAmount: 100 + index,
    status: statuses.get(taskKey),
  }));
  let base;
  let apiBase;
  const handler = async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const body = req.headers['content-type']?.includes('application/json')
      ? JSON.parse(bytes.toString('utf8') || '{}')
      : bytes;
    const url = new URL(req.url, `http://${req.headers.host}`);
    const origin = url.origin;
    requests.push({ method: req.method, path: url.pathname, search: url.search, body, headers: req.headers, origin });
    const json = (value, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };

    if (req.method === 'POST' && url.pathname.endsWith('/daily-task/list')) {
      json({ code: 0, data: { taskDate: '2026-12-15', list: tasks.map(task => ({ ...task, status: statuses.get(task.taskKey) })) } });
    } else if (req.method === 'POST' && url.pathname.endsWith('/daily-task/claim')) {
      statuses.set(body.taskKey, 0);
      json({ code: 0 });
    } else if (url.pathname === '/api/v1/chat' && req.method === 'POST') {
      createdSessions.add(body.sessionId);
      if (options.failChat) {
        json({ code: 'BILLING_PHOTON_NOT_ENOUGH', error: 'not enough photon' }, 402);
      } else if (options.receiptOnly) {
        json({ sessionId: body.sessionId, receipt: 'pending-receipt' }, 202);
      } else {
        const queryId = `query-${requests.length}`;
        acceptedQueries.set(queryId, { sessionId: body.sessionId, distributionAppId: body.distributionAppId });
        json({ sessionId: body.sessionId, ...(options.queryIdOnly ? {} : { workflowId: `workflow-${requests.length}` }), queryId });
      }
    } else if (url.pathname === '/api/v1/query-events' && req.method === 'POST') {
      const query = acceptedQueries.get(body.queryId);
      const nativeChannel = body.task_key === 'bohrium_science_space_web'
        ? body.distributionAppId === undefined
        : body.task_key === 'bohrium_science_space_app'
          ? body.distributionAppId === undefined && query?.distributionAppId === 'app'
          : body.distributionAppId === 'pc';
      if (query && nativeChannel && body.eventKey === `${body.userId}:${body.orgId}:${body.queryId}`) {
        if (options.completeOnEvent !== false) statuses.set(body.task_key, 1);
        json({ ok: true });
      } else {
        json({ ok: false }, 400);
      }
    } else if (url.pathname.startsWith('/api/v1/chat/') && url.pathname.endsWith('/cancel')) {
      json({ success: true });
    } else if (url.pathname === '/api/v1/sessions' && req.method === 'DELETE') {
      if (options.failDelete || (options.failCloudDelete && origin === base) || (options.failPlatformDelete && origin === apiBase)) return json({ error: 'cleanup unavailable' }, 503);
      const deleted = body.sessionIds.filter(id => createdSessions.delete(id) || id === 'previous-owned-session').length;
      deletedSessions.push(...body.sessionIds);
      json({ deleted });
    } else if (url.pathname === '/api/v1/scix/reader/examples' && req.method === 'GET') {
      json({ code: 0, data: { items: [{ caseId: exampleCaseId, title: 'The Materials Project' }] } });
    } else if (url.pathname === `/api/v1/scix/reader/examples/${exampleCaseId}/open` && req.method === 'POST') {
      json({ code: 0, data: { entryId: readerEntryId } });
    } else if (url.pathname === '/api/v1/scix/reader/entries' && req.method === 'GET') {
      json({ code: 0, data: { items: [{ id: readerEntryId, version: '2', source: { kind: 'knowledge_base', userResourceId: '12718103' }, preparation: { status: 'ready' } }] } });
    } else if (url.pathname === `/api/v1/scix/reader/entries/${readerEntryId}/document` && req.method === 'GET') {
      json({ code: 0, data: { kind: options.readerStatus ?? 'ready' } });
    } else {
      json({ error: `Unexpected fixture request ${req.method} ${url.pathname}` }, 404);
    }
  };
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const apiServer = createServer(handler);
  await new Promise(resolve => apiServer.listen(0, '127.0.0.1', resolve));
  apiBase = `http://127.0.0.1:${apiServer.address().port}`;
  t.after(async () => {
    await Promise.all([server, apiServer].map(server => new Promise(resolve => server.close(resolve))));
  });
  const payload = Buffer.from(JSON.stringify({
    userId: '42',
    orgId: '0',
    identity: { userId: '42', orgId: '0', userType: 'bohrVersion' },
  })).toString('base64url');
  return {
    base,
    apiBase,
    token: `header.${payload}.signature`,
    requests,
    statuses,
    createdSessions,
    deletedSessions,
    unrelatedSessions,
    client: new BohriumTasks({
      token: `header.${payload}.signature`,
      platformGatewayUrl: base,
      cloudBrainUrl: base,
      apiBaseUrl: apiBase,
      fetch,
    }),
  };
}

test('完成全部五项任务后按各端协议上报真实查询并只清理本次会话', async t => {
  const f = await fixture(t);
  const result = await f.client.run();

  assert.deepEqual(result.tasks.map(task => task.state), [
    'completed', 'completed', 'completed', 'completed', 'completed',
  ]);
  assert.equal(result.date, '2026-12-15');
  assert.equal(result.checkin.outcome, 'inactive');
  assert.equal(result.cleanup.pending.length, 0);
  const submittedSessionIds = new Set(f.requests.filter(request => request.path === '/api/v1/chat').map(request => request.body.sessionId));
  assert.equal(submittedSessionIds.size, 5);
  assert.deepEqual(new Set(result.cleanup.deleted), submittedSessionIds);
  assert.equal(f.unrelatedSessions.has('user-session'), true);
  assert.deepEqual(
    f.requests.filter(request => request.path === '/api/v1/query-events').map(request => request.body.task_key).sort(),
    [...taskKeys].sort(),
  );
  const events = f.requests.filter(request => request.path === '/api/v1/query-events').map(request => request.body);
  assert.ok(events.every(event => event.userId === 42 && event.orgId === 0));
  for (const event of events) {
    assert.equal(event.distributionAppId, ['bohrium_science_space_web', 'bohrium_science_space_app'].includes(event.task_key) ? undefined : 'pc');
  }
  const webQuery = f.requests.find(request => request.path === '/api/v1/chat' && request.search.includes('historyCapabilities='));
  assert.equal(new URLSearchParams(webQuery.search).get('historyCapabilities'), 'sessionForkHistoryV1');
  const appQuery = f.requests.find(request => request.path === '/api/v1/chat' && request.body.distributionAppId === 'app');
  assert.equal(events.filter(event => event.task_key === 'bohrium_science_space_app').length, 1);
  assert.ok(appQuery.body.text.includes('凸包距离'));
  assert.ok(events.every(event => event.queryId.startsWith('query-') && event.eventKey === `42:0:${event.queryId}`));
  assert.equal(f.requests.filter(request => request.path.endsWith('/daily-task/claim')).length, 5);
  assert.equal(f.requests.filter(request => request.path === '/api/v1/chat' && request.body.text.startsWith('请解释 Materials Project')).length, 1);
  assert.equal(f.requests.filter(request => request.path === '/api/v1/chat' && request.body.text.startsWith('请为一篇关于 Materials Project')).length, 1);
  const deleteRequests = f.requests.filter(request => request.path === '/api/v1/sessions' && request.method === 'DELETE');
  assert.equal(deleteRequests.length, submittedSessionIds.size * 2);
  for (const sessionId of submittedSessionIds) {
    const pair = deleteRequests.filter(request => request.body.sessionIds[0] === sessionId);
    assert.deepEqual(new Set(pair.map(request => request.origin)), new Set([f.base, f.apiBase]));
  }

  const exampleList = f.requests.find(request => request.path === '/api/v1/scix/reader/examples');
  const openedExample = f.requests.find(request => request.path === `/api/v1/scix/reader/examples/${exampleCaseId}/open`);
  const openedEntry = f.requests.find(request => request.path === '/api/v1/scix/reader/entries');
  assert.equal(exampleList.method, 'GET');
  assert.equal(openedExample.method, 'POST');
  assert.deepEqual(openedExample.body, {});
  assert.equal(new URLSearchParams(openedEntry.search).get('entryId'), readerEntryId);
  assert.ok(f.requests.some(request => request.path === `/api/v1/scix/reader/entries/${readerEntryId}/document` && request.method === 'GET'));
  assert.ok(f.requests.some(request => request.path === '/api/v1/chat' && request.body.readerEntryId === readerEntryId));
  assert.equal(f.requests.some(request => request.path.includes('/workspace/upload/')), false);
  assert.ok(result.tasks.filter(task => task.state === 'completed').every(task => task.retryable === undefined));
  const beforeRepeat = f.requests.length;
  const repeated = await new BohriumTasks({
    token: f.token,
    platformGatewayUrl: f.base,
    cloudBrainUrl: f.base,
    apiBaseUrl: f.apiBase,
    fetch,
  }).run();
  assert.deepEqual(repeated.tasks.map(task => task.state), result.tasks.map(task => task.state));
  assert.equal(f.requests.length, beforeRepeat + 1);
  assert.equal(f.requests.filter(request => request.path === '/api/v1/query-events').length, 5);
});

test('已有三项完成时只补齐 Web 和 App，分别处理已领取与待领取状态', async t => {
  const f = await fixture(t);
  for (const key of ['bohrium_science_space_client', 'bohrium_literature_reading', 'bohrium_academic_writing']) f.statuses.set(key, 1);
  f.statuses.set('bohrium_science_space_web', 0);

  const result = await f.client.run();

  assert.ok(result.tasks.every(task => task.state === 'completed'));
  const submitted = f.requests.filter(request => request.path === '/api/v1/chat');
  assert.equal(submitted.length, 2);
  const events = f.requests.filter(request => request.path === '/api/v1/query-events');
  assert.deepEqual(events.map(request => request.body.task_key).sort(), ['bohrium_science_space_app', 'bohrium_science_space_web']);
  assert.deepEqual(
    f.requests.filter(request => request.path.endsWith('/daily-task/claim')).map(request => request.body.taskKey),
    ['bohrium_science_space_app'],
  );
  assert.deepEqual(new Set(result.cleanup.deleted), new Set(submitted.map(request => request.body.sessionId)));
  assert.deepEqual(result.cleanup.pending, []);
  assert.equal(f.unrelatedSessions.has('user-session'), true);
});

test('仅返回 queryId 的受理响应仍可完成任务并清理会话', async t => {
  const f = await fixture(t, { queryIdOnly: true });
  const result = await f.client.run();

  assert.deepEqual(result.tasks.map(task => task.state), Array(5).fill('completed'));
  assert.equal(f.requests.filter(request => request.path === '/api/v1/query-events').length, 5);
  assert.deepEqual(result.cleanup.pending, []);
  assert.equal(f.createdSessions.size, 0);
});

test('仅有 receipt 时保留领取状态，等待查询标识并清理自建会话', async t => {
  const f = await fixture(t, { receiptOnly: true });
  const result = await f.client.run();

  assert.deepEqual(result.tasks.map(task => task.state), Array(5).fill('claimed'));
  assert.ok(result.tasks.every(task => task.retryable && task.message.includes('查询标识')));
  assert.equal(f.requests.filter(request => request.path === '/api/v1/query-events').length, 0);
  assert.deepEqual(result.cleanup.pending, []);
  assert.equal(f.createdSessions.size, 0);
  assert.equal(f.unrelatedSessions.has('user-session'), true);
});

test('业务拒绝保持服务端领取状态并清理已创建会话', async t => {
  const f = await fixture(t, { failChat: true, failDelete: true });
  const result = await f.client.run();

  assert.equal(result.tasks.find(task => task.key === 'bohrium_science_space_client').state, 'claimed');
  assert.match(result.tasks.find(task => task.key === 'bohrium_science_space_client').message, /HTTP 402/);
  assert.equal(f.requests.filter(request => request.path === '/api/v1/query-events').length, 0);
  assert.deepEqual(result.cleanup.pending, [...f.createdSessions]);
  assert.deepEqual(new Set(result.cleanup.deleted), new Set());
  assert.equal(f.unrelatedSessions.has('user-session'), true);
});

test('Reader example 解析失败时不提交阅读问题或查询事件', async t => {
  const f = await fixture(t, { readerStatus: 'failed' });
  const result = await f.client.run();

  const reading = result.tasks.find(task => task.key === 'bohrium_literature_reading');
  assert.equal(reading.state, 'claimed');
  assert.match(reading.message, /failed/);
  assert.equal(reading.retryable, true);
  assert.equal(f.requests.some(request => request.path === '/api/v1/chat' && request.body.readerEntryId), false);
  assert.equal(f.requests.filter(request => request.path === '/api/v1/query-events' && request.body.task_key === 'bohrium_literature_reading').length, 0);
});

test('upgrade_required 返回资格状态且不提交阅读提问', async t => {
  const f = await fixture(t, { readerStatus: 'upgrade_required' });
  const result = await f.client.run();
  const reading = result.tasks.find(task => task.key === 'bohrium_literature_reading');

  assert.equal(reading.state, 'claimed');
  assert.equal(reading.eligibility, 'upgrade_required');
  assert.equal(reading.retryable, false);
  assert.match(reading.message, /upgrade_required/);
  assert.equal(f.requests.some(request => request.path === '/api/v1/chat' && request.body.readerEntryId), false);
  assert.equal(f.requests.filter(request => request.path === '/api/v1/query-events' && request.body.task_key === 'bohrium_literature_reading').length, 0);
});

test('解析状态未就绪时保留可重试状态', async t => {
  const f = await fixture(t, { readerStatus: 'parsing' });
  const result = await f.client.run();
  const reading = result.tasks.find(task => task.key === 'bohrium_literature_reading');

  assert.equal(reading.state, 'claimed');
  assert.equal(reading.retryable, true);
  assert.match(reading.message, /parsing/);
  assert.equal(f.requests.some(request => request.path === '/api/v1/chat' && request.body.readerEntryId), false);
});

test('查询事件已接受但任务列表未完成时保留重试标记', async t => {
  const f = await fixture(t, { completeOnEvent: false });
  const result = await f.client.run();
  const clientTask = result.tasks.find(task => task.key === 'bohrium_science_space_client');

  assert.equal(clientTask.state, 'claimed');
  assert.equal(clientTask.retryable, true);
  assert.match(clientTask.message, /尚未确认完成/);
});

test('已中止时先清理上次运行会话且不领取新任务', async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  controller.abort();
  const result = await f.client.run({ signal: controller.signal, pendingSessions: ['previous-owned-session'] });

  assert.deepEqual(result.cleanup.deleted, ['previous-owned-session']);
  assert.deepEqual(new Set(f.requests.filter(request => request.method === 'DELETE').map(request => request.origin)), new Set([f.base, f.apiBase]));
  assert.deepEqual(result.cleanup.pending, []);
  assert.equal(f.requests.some(request => request.path.endsWith('/daily-task/claim')), false);
  assert.equal(f.requests.some(request => request.path === '/api/v1/chat'), false);
  assert.equal(f.unrelatedSessions.has('user-session'), true);
});

test('每日任务已完成时重复运行只读取服务端状态', async t => {
  const f = await fixture(t);
  for (const key of taskKeys) {
    f.statuses.set(key, 1);
  }
  const result = await f.client.run();

  assert.equal(result.tasks.filter(task => task.state === 'completed').length, 5);
  assert.equal(f.requests.filter(request => request.path.endsWith('/daily-task/claim')).length, 0);
  assert.equal(f.requests.filter(request => request.path === '/api/v1/chat').length, 0);
  assert.equal(f.requests.filter(request => request.path === '/api/v1/query-events').length, 0);
  assert.equal(f.requests.filter(request => request.path === '/api/v1/sessions' && request.method === 'DELETE').length, 0);
});
