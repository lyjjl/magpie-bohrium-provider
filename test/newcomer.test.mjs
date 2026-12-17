import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BohriumNewcomerTasks } from '../src/newcomer.mjs';

const keys = ['ai_tutor_asking', 'gpt_pro_asking_v2', 'follow_up_guide', 'save_to_note', 'open_paper_detail', 'collect_paper', 'share_conversation'];
const taskListPath = '/platform-gateway/v1/novice_task/list';
const sigma = '/bohrapi/v1/sigma-search';
const library = '/bohrapi/v1/literature-sage';

function fixture(options = {}) {
  const calls = [];
  const statuses = new Map(keys.map(key => [key, options.statuses?.[key] ?? 0]));
  const sessions = new Set(['user-session']);
  const notes = new Set(['user-note']);
  const paper = { paperId: 'fixture-materials-paper', publicationId: 998, paperType: 0, title: 'Materials Project' };
  const memberships = new Map([['user-paper', ['user-folder']], [paper.paperId, [...(options.preexistingFolders ?? [])]]]);
  const shares = new Set(['user-session']);
  const stages = [{ stage: 1, status: 0, rewardPhoton: 100 }];
  let serial = 0;
  let lastSession;
  const finish = (sessionId, text = 'Materials Project is a computed materials database.') => `event: message\ndata: ${JSON.stringify({ sessionId, system: { event: { type: 'finish' }, status: options.omitFinishState ? {} : { finish_state: options.finishState ?? 'success' } }, channel: { questionId: `question-${serial}`, answerId: `answer-${serial}`, uiInfo: { content: { text } }, entities: options.missingPaper ? [] : [paper] } })}\n\n`;
  const json = data => Response.json({ code: 0, data });
  const complete = key => { if (options.confirm !== false && statuses.has(key)) statuses.set(key, 1); };
  const fetch = async (input, init = {}) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    const method = init.method ?? 'GET';
    calls.push({ path: url.pathname, search: url.search, method, body, headers, signal: init.signal });
    assert.equal(headers.get('authorization'), 'Bearer test-token');
    assert.equal(headers.get('x-bohrium-platform'), 'web');
    assert.equal(headers.get('content-language'), 'zh-cn');
    assert.deepEqual(JSON.parse(Buffer.from(headers.get('x-bohrium-params'), 'base64').toString()), { loginSource: 'phone_code', utmSource: '' });
    if (url.pathname === taskListPath) {
      if (options.failList) throw new Error('network disconnected');
      assert.equal(url.searchParams.get('scene'), 'novice_task_membership');
      return json({ createTimeStamp: options.createTimeStamp ?? Math.floor(Date.now() / 1000), taskDays: options.taskDays ?? 7, isShowNoviceTask: options.visible !== false, isAllTaskDone: options.isAllTaskDone ?? false, stageStatus: stages, tasks: options.empty ? [] : [...statuses].map(([taskKey, taskStatus]) => ({ taskKey, taskStatus, taskNameZh: `原生任务 ${taskKey}`, rewardPhoton: 10 })) });
    }
    if (options.handler) {
      const response = await options.handler({ url, method, body, headers, signal: init.signal, sessions, notes, memberships, shares, complete });
      if (response) return response;
    }
    if (url.pathname === `${sigma}/api/v1/snp/version`) return json({ version: '1.0.0' });
    if (url.pathname === `${sigma}/api/gray/check`) {
      assert.deepEqual(body, { scenes: ['paper', 'adk_science_navigator'], snp_version: '1.0.0' });
      return json({ paper: { inGray: options.paperGray !== false }, adk_science_navigator: { inGray: options.adkGray !== false } });
    }
    if (url.pathname === `${sigma}/api/v4/ai_search/sessions`) {
      if (options.denyChat) return Response.json({ code: 402001, message: 'photon balance required' });
      lastSession = `owned-session-${++serial}`;
      sessions.add(lastSession);
      return json({ sessionId: lastSession });
    }
    if (url.pathname.endsWith('/history')) {
      const create = [...calls].reverse().find(call => call.path.endsWith('/ai_search/sessions'));
      if (create.body.model === 'reason') complete('ai_tutor_asking');
      if (create.body.model === 'pro') complete('gpt_pro_asking_v2');
      return json({ historyData: [{ channel: { role: 'assistant', uiInfo: { content: { text: 'Materials Project provides computed material properties.' } }, entities: [paper] }, system: { event: { type: 'finish' }, status: { finish_state: 'success' } } }], need_stream: false });
    }
    if (url.pathname === `${sigma}/api/v3/session/chat_agent`) {
      assert.ok(sessions.has(body.SNPReq.sessionId));
      assert.notEqual(body.SNPReq.sessionId, 'user-session');
      lastSession = body.SNPReq.sessionId;
      return json({ questionID: `question-${serial}` });
    }
    if (url.pathname.endsWith('/stream')) {
      const sessionId = url.pathname.split('/').at(-2);
      assert.ok(sessions.has(sessionId));
      assert.equal(headers.get('accept'), 'text/event-stream');
      if (options.streamError) return new Response('event: stream_error\ndata: {}\n\n', { headers: { 'content-type': 'text/event-stream' } });
      const request = [...calls].reverse().find(call => call.path.endsWith('/ai_search/sessions') || call.path.endsWith('/session/chat_agent'));
      const model = request.body.model ?? request.body.SNPReq.system.payload.model;
      if (!['failed', 'cancelled'].includes(options.finishState)) {
        if (request.path.endsWith('/session/chat_agent')) complete('follow_up_guide');
        else if (model === 'reason') complete('ai_tutor_asking');
        else if (model === 'pro') complete('gpt_pro_asking_v2');
      }
      return new Response(finish(sessionId), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.pathname === `${library}/api/v1/notebook/list`) {
      assert.deepEqual(body, { sortBy: 'updateTime', order: 'desc' });
      return json({ list: [{ notebookType: 1, notebookNodeId: 100 }] });
    }
    if (url.pathname === `${library}/api/v1/notebook/note/create`) {
      assert.equal(body.notebookNodeId, 100);
      assert.match(body.content, /Materials Project/u);
      assert.ok(body.source.url.includes(lastSession));
      assert.equal(body.scene, undefined);
      const noteNodeId = `owned-note-${++serial}`;
      notes.add(noteNodeId);
      complete('save_to_note');
      return json({ noteNodeId });
    }
    if (url.pathname === `${library}/api/v1/notebook/note/delete`) {
      if (options.failCleanup) return Response.json({ code: 502 });
      assert.ok(body.noteNodeIds.every(id => id !== 'user-note'));
      for (const id of body.noteNodeIds) notes.delete(id);
      return json({});
    }
    if (url.pathname === `${library}/api/v1/paper/detail`) {
      assert.deepEqual(body, { paperList: [{ paperId: paper.paperId, publicationId: paper.publicationId }] });
      complete('open_paper_detail');
      return json([paper]);
    }
    if (url.pathname === `${library}/api/v1/folder/directory`) {
      assert.equal(url.searchParams.get('folderId'), '0');
      return json({ result: [{ folderId: 201, name: 'User library', parentId: 0, privilege: 1, subFolders: [] }] });
    }
    if (url.pathname === `${library}/api/v1/favorite/paper/folders`) {
      assert.deepEqual(body, { paperId: paper.paperId, publicationId: paper.publicationId, paperType: 0 });
      return json({ parentIds: [...memberships.get(paper.paperId)] });
    }
    if (url.pathname === `${library}/api/v1/favorite/paper/set`) {
      const previous = memberships.get(paper.paperId);
      const addedParentIds = body.parentIds.filter(id => !previous.includes(id));
      memberships.set(paper.paperId, [...body.parentIds]);
      if (addedParentIds.includes(201)) {
        complete('collect_paper');
        if (options.concurrentFavorite) memberships.get(paper.paperId).push(202);
      }
      return json({ addedParentIds });
    }
    if (url.pathname.endsWith('/share')) {
      const sessionId = url.pathname.split('/').at(-2);
      assert.equal(method, 'PUT');
      assert.ok(sessions.has(sessionId));
      assert.notEqual(sessionId, 'user-session');
      if (body.share) { shares.add(sessionId); complete('share_conversation'); }
      else shares.delete(sessionId);
      return json({});
    }
    if (url.pathname.endsWith('/cancel')) return json({});
    if (url.pathname === `${sigma}/api/v3/session/delete`) {
      assert.equal(method, 'POST');
      if (options.failCleanup) return Response.json({ code: 502, message: 'cleanup deferred' });
      assert.notEqual(body.sessionId, 'user-session');
      sessions.delete(body.sessionId);
      return json({});
    }
    throw new Error(`Unexpected fixture request ${method} ${url.pathname}`);
  };
  return { client: new BohriumNewcomerTasks({ token: 'test-token', fetch }), calls, statuses, sessions, notes, memberships, shares, stages, finish, json, complete, paper, get lastSession() { return lastSession; } };
}

test('七项原生行为经服务端确认后完成，只清理插件自建资源', async () => {
  const f = fixture();
  const result = await f.client.run();
  assert.equal(result.state, 'completed');
  assert.deepEqual(result.tasks.map(task => task.key), keys);
  assert.ok(result.tasks.every(task => task.state === 'completed' && task.status === 1));
  assert.deepEqual(result.stages, f.stages);
  assert.deepEqual(f.sessions, new Set(['user-session']));
  assert.deepEqual(f.notes, new Set(['user-note']));
  assert.deepEqual(f.shares, new Set(['user-session']));
  assert.deepEqual(f.memberships.get('user-paper'), ['user-folder']);
  assert.deepEqual(f.memberships.get(f.paper.paperId), []);
  assert.deepEqual(result.cleanup.pending, []);
  assert.deepEqual(result.cleanup.deleted.map(item => item.kind).sort(), ['favorite', 'note', 'session', 'session', 'share']);
  const followup = f.calls.find(call => call.path.endsWith('/session/chat_agent'));
  const creates = f.calls.filter(call => call.path.endsWith('/ai_search/sessions'));
  assert.equal(followup.body.SNPReq.sessionId, 'owned-session-2');
  assert.equal(followup.body.SNPReq.system.payload.sessionId, 'owned-session-2');
  assert.deepEqual(creates.map(call => call.body.model), ['reason', 'pro']);
  assert.equal(f.calls.some(call => call.path.endsWith('/novice_task/done') || call.path.endsWith('/session/list')), false);
  const before = f.calls.length;
  const repeat = await f.client.run();
  assert.equal(repeat.state, 'completed');
  assert.equal(f.calls.length, before + 1);
});

test('仅授权 AI 小导师时只执行该项，保留其余六项等待', async () => {
  const f = fixture();
  const result = await f.client.run({ taskKeys: ['ai_tutor_asking'] });
  assert.equal(result.state, 'active');
  assert.equal(result.tasks[0].state, 'completed');
  assert.ok(result.tasks.slice(1).every(task => task.state === 'pending' && task.status === 0));
  assert.deepEqual(f.calls.filter(call => call.path.endsWith('/ai_search/sessions')).map(call => call.body.model), ['reason']);
  assert.equal(f.calls.some(call => call.path.startsWith(library) || call.path.endsWith('/session/chat_agent') || call.path.endsWith('/share')), false);
  assert.deepEqual(f.sessions, new Set(['user-session']));
  assert.deepEqual(result.cleanup.pending, []);
  const before = f.calls.length;
  await f.client.run({ taskKeys: ['ai_tutor_asking'] });
  assert.equal(f.calls.length, before + 1);
});

test('已有三项问答进度仅准备一个自有 Pro 上下文，并补齐四项内容行为', async () => {
  const f = fixture({ statuses: Object.fromEntries(keys.slice(0, 3).map(key => [key, 1])) });
  const result = await f.client.run();
  assert.equal(result.state, 'completed');
  assert.equal(f.calls.filter(call => call.path.endsWith('/ai_search/sessions')).length, 1);
  assert.equal(f.calls.some(call => call.path.endsWith('/session/chat_agent')), false);
  assert.equal(f.calls.some(call => call.body?.model === 'reason'), false);
  assert.deepEqual(f.notes, new Set(['user-note']));
});

test('收藏清理仅移除本次 addedParentIds，保留原有和并发新增的用户目录', async () => {
  const f = fixture({ preexistingFolders: [203], concurrentFavorite: true, statuses: Object.fromEntries(keys.filter(key => key !== 'collect_paper').map(key => [key, 1])) });
  const result = await f.client.run();
  assert.equal(result.state, 'completed');
  assert.deepEqual(f.memberships.get(f.paper.paperId), [203, 202]);
  const resource = result.cleanup.deleted.find(item => item.kind === 'favorite');
  assert.deepEqual(resource.addedParentIds, [201]);
  assert.deepEqual(f.memberships.get('user-paper'), ['user-folder']);
});

test('引用未返回真实文献标识时保留任务原始状态，不提交虚构详情或收藏', async () => {
  const f = fixture({ missingPaper: true, statuses: Object.fromEntries(keys.filter(key => !['open_paper_detail', 'collect_paper'].includes(key)).map(key => [key, 1])) });
  const result = await f.client.run();
  assert.equal(result.state, 'failed');
  for (const key of ['open_paper_detail', 'collect_paper']) {
    const task = result.tasks.find(item => item.key === key);
    assert.equal(task.state, 'failed');
    assert.equal(task.status, 0);
    assert.match(task.message, /paperId/u);
  }
  assert.equal(f.calls.some(call => call.path.endsWith('/paper/detail') || call.path.endsWith('/favorite/paper/set')), false);
  assert.deepEqual(f.sessions, new Set(['user-session']));
});

test('追问流中止后按真实 questionID 取消，再清理自建会话', async () => {
  const controller = new AbortController();
  let streams = 0;
  const f = fixture({
    statuses: Object.fromEntries(keys.filter(key => key !== 'follow_up_guide').map(key => [key, 1])),
    handler: ({ url }) => {
      if (url.pathname.endsWith('/stream') && ++streams === 2) {
        controller.abort(new DOMException('fixture aborted', 'AbortError'));
        return new Response(new ReadableStream({ start(stream) { stream.error(controller.signal.reason); } }), { headers: { 'content-type': 'text/event-stream' } });
      }
    },
  });
  const result = await f.client.run({ signal: controller.signal });
  assert.equal(result.state, 'failed');
  const cancel = f.calls.findIndex(call => call.path.endsWith('/questions/question-1/cancel'));
  const deletion = f.calls.findIndex(call => call.path.endsWith('/session/delete'));
  assert.ok(cancel >= 0 && deletion > cancel);
  assert.equal(f.calls[cancel].signal.aborted, false);
  assert.deepEqual(f.sessions, new Set(['user-session']));
  assert.deepEqual(result.cleanup.pending, []);
});

test('首问 ready 后断流仍取消该真实问题，再删除自建会话', async () => {
  let emittedReady = false;
  const f = fixture({
    statuses: Object.fromEntries(keys.slice(1).map(key => [key, 1])),
    handler: ({ url }) => {
      if (!url.pathname.endsWith('/stream')) return;
      return new Response(new ReadableStream({
        pull(controller) {
          if (emittedReady) {
            controller.error(new Error('disconnected after ready'));
          } else {
            emittedReady = true;
            controller.enqueue(new TextEncoder().encode('event: ready\ndata: {"sessionId":"owned-session-1","questionId":"ready-question","answerId":"ready-answer"}\n\n'));
          }
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const result = await f.client.run();
  assert.equal(result.state, 'failed');
  const cancel = f.calls.findIndex(call => call.path.endsWith('/questions/ready-question/cancel'));
  const deletion = f.calls.findIndex(call => call.path.endsWith('/session/delete'));
  assert.ok(cancel >= 0 && deletion > cancel);
  assert.deepEqual(f.sessions, new Set(['user-session']));
  assert.deepEqual(result.cleanup.pending, []);
});

test('原生 finish 省略 finish_state 时仍按终止事件收尾', async () => {
  const f = fixture({ omitFinishState: true, statuses: Object.fromEntries(keys.slice(1).map(key => [key, 1])) });
  const result = await f.client.run();
  assert.equal(result.tasks[0].state, 'completed');
  assert.equal(f.calls.some(call => call.path.endsWith('/cancel')), false);
  assert.deepEqual(f.sessions, new Set(['user-session']));
});

test('隐藏目录与空目录只读取原生状态，保留奖励和阶段数据', async () => {
  for (const options of [{ visible: false }, { empty: true }]) {
    const f = fixture(options);
    const result = await f.client.run();
    assert.equal(result.state, 'inactive');
    assert.deepEqual(result.stages, f.stages);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(result.cleanup, { deleted: [], pending: [] });
  }
});

test('按创建秒时间和 taskDays 计算截止时间，已到期目录保持只读', async () => {
  const created = Math.floor(Date.now() / 1000) - 3 * 86400;
  const f = fixture({ createTimeStamp: created, taskDays: 2 });
  const result = await f.client.run();
  assert.equal(result.state, 'expired');
  assert.equal(result.expiresAt, (created + 2 * 86400) * 1000);
  assert.equal(f.calls.length, 1);
});

test('原生状态 1、2、3 保持已完成，重复运行只读', async () => {
  const f = fixture({ statuses: Object.fromEntries(keys.map((key, index) => [key, index % 3 + 1])) });
  const result = await f.client.run();
  assert.equal(result.state, 'completed');
  assert.ok(result.tasks.every(task => task.state === 'completed' && task.rewardPhoton === 10));
  assert.deepEqual(result.tasks.map(task => task.status), keys.map((_, index) => index % 3 + 1));
  assert.equal(f.calls.length, 1);
});

test('未知任务键和状态保持原样，不触发猜测动作', async () => {
  const f = fixture({ statuses: Object.fromEntries(keys.map(key => [key, 9])) });
  f.statuses.set('new-server-task', 0);
  const result = await f.client.run();
  assert.equal(result.state, 'active');
  assert.equal(result.tasks.find(task => task.key === 'new-server-task').state, 'unknown');
  assert.ok(result.tasks.filter(task => keys.includes(task.key)).every(task => task.state === 'unknown' && task.status === 9));
  assert.equal(f.calls.length, 1);
});

test('后端仍返回待完成时保持 pending，不以原生请求受理代替服务端确认', async () => {
  const f = fixture({ confirm: false, statuses: Object.fromEntries(keys.slice(1).map(key => [key, 1])) });
  const result = await f.client.run();
  assert.equal(result.state, 'active');
  const task = result.tasks.find(task => task.key === 'ai_tutor_asking');
  assert.equal(task.status, 0);
  assert.equal(task.state, 'pending');
  assert.equal(task.retryable, true);
  assert.ok(f.calls.some(call => call.path.endsWith('/stream')));
  assert.deepEqual(f.sessions, new Set(['user-session']));
});

test('AI 导师和 Pro 按当前灰度与语义模型选择目标，不读取用户历史', async () => {
  for (const adkGray of [true, false]) {
    const f = fixture({ adkGray, statuses: Object.fromEntries(keys.slice(2).map(key => [key, 1])) });
    const result = await f.client.run();
    assert.equal(result.state, 'completed');
    const creates = f.calls.filter(call => call.path.endsWith('/ai_search/sessions'));
    assert.equal(creates.length, 2);
    assert.deepEqual(creates.map(call => call.body.model), ['reason', 'pro']);
    assert.deepEqual(creates.map(call => call.body.scene), [adkGray ? 'adk_science_navigator' : 'paper', 'paper']);
    for (const call of creates) {
      assert.equal(call.body.snp_version, '1.0.0');
      assert.deepEqual(call.body.resource_id_list, []);
      assert.equal(call.body.journal_type, 'foreign');
      assert.equal(call.body.SNPReq.channel.schema, 'fe');
      assert.equal(call.body.SNPReq.channel.role, 'user');
      assert.equal(call.body.SNPReq.channel.uiInfo.subType, '@bohrium-chat/common/markdown');
      assert.equal(call.headers.get('accept'), 'application/json, text/plain, */*');
      assert.deepEqual(call.body.SNPReq.channel.state, {});
      assert.deepEqual(call.body.SNPReq.channel.meta, {});
      assert.deepEqual(call.body.SNPReq.system.payload, {
        model: call.body.model,
        agentId: call.body.scene === 'paper' ? 'sn' : 'science_navigator',
        sessionId: '',
        scene: call.body.scene,
        streaming: true,
        biz: {
          sn: { model: call.body.model, modelOptionKey: `${call.body.model === 'reason' ? 'science_navigator' : 'sn'}:${call.body.model}`, discipline: 'All', journal_type: 'foreign' },
          uploadList: [],
        },
      });
    }
    assert.equal(f.calls.some(call => call.path.endsWith('/session/list') || call.path.endsWith('/novice_task/done')), false);
    assert.deepEqual(f.sessions, new Set(['user-session']));
  }
});

test('已有问答进度时追问仍创建自有会话，不选择用户历史', async () => {
  const f = fixture({ statuses: Object.fromEntries(keys.filter(key => key !== 'follow_up_guide').map(key => [key, 1])) });
  const result = await f.client.run();
  assert.equal(result.state, 'completed');
  const followup = f.calls.find(call => call.path.endsWith('/session/chat_agent'));
  assert.equal(followup.body.SNPReq.sessionId, f.lastSession);
  assert.equal(followup.body.SNPReq.system.payload.sessionId, f.lastSession);
  assert.equal(f.calls.filter(call => call.path.endsWith('/ai_search/sessions')).length, 1);
  assert.equal(f.calls.some(call => call.path.endsWith('/session/list')), false);
  assert.deepEqual(f.sessions, new Set(['user-session']));
});

test('非 SNP 灰度分支按原生 v4 创建并从自有会话历史恢复回答', async () => {
  const f = fixture({ adkGray: false, paperGray: false, statuses: Object.fromEntries(keys.slice(2).map(key => [key, 1])) });
  const result = await f.client.run();
  assert.equal(result.state, 'completed');
  const creates = f.calls.filter(call => call.path.endsWith('/ai_search/sessions'));
  assert.ok(creates.every(call => !Object.hasOwn(call.body, 'SNPReq') && call.body.scene === 'paper'));
  assert.equal(f.calls.filter(call => call.path.endsWith('/history')).length, 2);
  assert.equal(f.calls.some(call => call.path.endsWith('/stream')), false);
  assert.deepEqual(f.sessions, new Set(['user-session']));
});

test('新建笔记和会话清理结果可序列化持久化，并由下次运行准确重试', async () => {
  const f = fixture({ failCleanup: true });
  const result = await f.client.run();
  const pending = JSON.parse(JSON.stringify(result.cleanup.pending));
  assert.deepEqual(pending.map(item => item.kind).sort(), ['note', 'session', 'session']);
  const next = fixture({ visible: false });
  const retried = await next.client.run({ pendingCleanup: pending });
  assert.deepEqual(retried.cleanup.deleted, pending);
  assert.deepEqual(retried.cleanup.pending, []);
  assert.deepEqual(next.notes, new Set(['user-note']));
  assert.deepEqual(next.sessions, new Set(['user-session']));
});

for (const status of [200, 405]) test(`站点 HTML HTTP ${status} 保留真实进度并停止本轮依赖操作`, async () => {
  const f = fixture({
    handler: ({ url }) => url.pathname.endsWith('/ai_search/sessions')
      ? new Response('<html><meta name="aliyun_waf_aa" content="fixture"></html>', { status, headers: { 'content-type': 'text/html' } })
      : undefined,
  });
  const result = await f.client.run();
  assert.equal(result.state, 'failed');
  assert.equal(result.message, status === 200 ? '站点验证待完成' : '站点安全校验 HTTP 405');
  assert.ok(result.tasks.every(task => task.status === 0));
  assert.equal(result.tasks[0].state, 'failed');
  assert.ok(result.tasks.slice(1).every(task => task.state === 'pending'));
  assert.equal(f.calls.filter(call => call.path.endsWith('/ai_search/sessions')).length, 1);
  assert.equal(f.calls.some(call => call.path.endsWith('/stream') || call.path.startsWith(library)), false);
  assert.deepEqual(result.cleanup, { deleted: [], pending: [] });
});

test('业务拒绝保持原始任务状态并报告失败，不伪造完成', async () => {
  const f = fixture({ denyChat: true, statuses: Object.fromEntries(keys.slice(1).map(key => [key, 1])) });
  const result = await f.client.run();
  assert.equal(result.state, 'failed');
  const task = result.tasks.find(task => task.key === 'ai_tutor_asking');
  assert.equal(task.state, 'failed');
  assert.equal(task.status, 0);
  assert.match(task.message, /402001|photon balance/u);
  assert.equal(f.calls.some(call => call.path.endsWith('/stream')), false);
});

for (const options of [{ streamError: true }, { finishState: 'failed' }, { finishState: 'cancelled' }]) {
  test(`SSE ${JSON.stringify(options)} 保留真实状态并清理自建会话`, async () => {
    const f = fixture({ ...options, statuses: Object.fromEntries(keys.slice(1).map(key => [key, 1])) });
    const result = await f.client.run();
    assert.equal(result.state, 'failed');
    assert.equal(result.tasks[0].state, 'failed');
    assert.equal(result.tasks[0].status, 0);
    assert.deepEqual(f.sessions, new Set(['user-session']));
    assert.deepEqual(result.cleanup.pending, []);
  });
}

test('网络读取异常转为报告，保留可供每日自动化继续处理的结果', async () => {
  const f = fixture({ failList: true });
  const result = await f.client.run();
  assert.equal(result.state, 'failed');
  assert.match(result.message, /network disconnected/u);
  assert.deepEqual(result.cleanup.pending, []);
});

test('重试上次自建会话清理，信号中止也保持清理能力', async () => {
  const pending = [{ kind: 'session', sessionId: 'previous-owned-session' }];
  const f = fixture({ visible: false });
  const controller = new AbortController();
  controller.abort();
  const result = await f.client.run({ signal: controller.signal, pendingCleanup: pending });
  assert.deepEqual(result.cleanup.deleted, pending);
  assert.equal(f.calls[0].path, `${sigma}/api/v3/session/delete`);
  assert.equal(f.calls[0].signal.aborted, false);
  assert.ok(f.sessions.has('user-session'));
});

test('清理异常按原资源 ID 返回，后续运行可再次提交', async () => {
  const pending = [{ kind: 'session', sessionId: 'previous-owned-session' }];
  const first = fixture({ visible: false, failCleanup: true });
  const result = await first.client.run({ pendingCleanup: pending });
  assert.deepEqual(result.cleanup.pending, pending);
  const second = fixture({ visible: false });
  const retried = await second.client.run({ pendingCleanup: result.cleanup.pending });
  assert.deepEqual(retried.cleanup.deleted, pending);
  assert.deepEqual(retried.cleanup.pending, []);
});
