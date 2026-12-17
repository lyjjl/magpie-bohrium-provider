import { test } from 'node:test';
import assert from 'node:assert/strict';
import BohriumPlugin, { _internal } from '../index.mjs';

function accountStore(initial) {
  let auth = initial;
  let tail = Promise.resolve();
  const client = {
    auth: {
      set: async ({ body }) => { auth = body; },
      lock: async (_path, callback) => {
        const result = tail.then(() => callback(auth));
        tail = result.catch(() => {});
        return result;
      },
    },
  };
  return { client, getAuth: async () => auth, replace: value => { auth = value; } };
}
const emptyRun = date => ({
  date, tasks: [], checkin: { outcome: 'inactive' }, cleanup: { deleted: [], pending: [] },
  newcomer: { state: 'inactive', tasks: [], stages: [], cleanup: { deleted: [], pending: [] } },
});
async function postLoginLocal(url, route, value) {
  return fetch(new URL(route, url), {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify(value),
  });
}


test('API 聚合账号读取用量与签到时保持纯推理模式', async () => {
  let calls = 0;
  const hooks = await BohriumPlugin({ client: {} }, { fetch: async () => { calls++; throw new Error('unexpected network'); } });
  const getAuth = async () => ({ type: 'api', key: 'gateway-only' });
  assert.deepEqual(await hooks.auth.usage(getAuth), { plan: 'API 聚合', windows: [] });
  assert.equal((await hooks.auth.checkin(getAuth)).outcome, 'ineligible');
  assert.equal(calls, 0);
});

test('provider 默认 Responses，已有用户配置保持原样', async () => {
  const hooks = await BohriumPlugin({ client: {} });
  const config = {};
  await hooks.config(config);
  assert.equal(config.provider.bohrium.npm, '@ai-sdk/openai');
  assert.equal(config.provider.bohrium.api, 'https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm');
  const existing = { provider: { bohrium: { name: '本机玻尔', models: { mine: { name: '自选模型' } } } } };
  await hooks.config(existing);
  assert.equal(existing.provider.bohrium.models.mine.name, '自选模型');
  assert.equal(existing.provider.bohrium.name, '本机玻尔');
});

test('授权入口保留推荐手机号登录并以独立注册入口完成本地注册流程', async t => {
  const calls = [];
  const token = jwt('42', 1_900_000_000);
  const registrationUrl = 'https://l.dp-lib.com/ieRTpZBU';
  let bound = false;
  const request = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init.method ?? 'GET', body, headers: init.headers });
    if (url.href === registrationUrl) {
      assert.equal(new Headers(init.headers).has('Authorization'), false);
      const response = Response.json({});
      Object.defineProperty(response, 'url', {
        value: 'https://www.bohrium.com/bohrscience/invite?activityId=2&ref=fixture-inviter',
      });
      return response;
    }
    const endpoint = url.pathname.startsWith('/platform-gateway/v1/activity/invite/')
      ? url.pathname.split('/').at(-1) : undefined;
    if (endpoint === 'ref') return Response.json({ code: 0, data: { ref: 'fixture-own-ref' } });
    if (endpoint === 'detail') return Response.json({ code: 0, data: { queryEligible: true, invitee: bound
      ? { status: 'bound', inviterRef: 'fixture-inviter', boundAt: 1 }
      : { status: 'not_bound' } } });
    if (endpoint === 'bind') {
      assert.deepEqual(body, { ref: 'fixture-inviter' });
      bound = true;
      return Response.json({ code: 0, data: {} });
    }
    if (url.pathname === '/api/captcha/encrypt_appid') return Response.json({ code: 0, data: { signAppIdStr: 'signed-app-id' } });
    if (url.pathname === '/api/account/code/send_by_phone_v3') return Response.json({ code: 0, data: {} });
    if (url.pathname === '/api/account/v2/login/phone_code') {
      assert.equal(body.phoneCode, '012345');
      return Response.json({ code: 0, data: { token } });
    }
    if (url.pathname === '/api/v1/auth/me') return Response.json({ userId: '42', phone: '13000000000' });
    throw new Error(`Unexpected fixture request ${init.method ?? 'GET'} ${url.href}`);
  };
  const hooks = await BohriumPlugin({ client: {} }, {
    fetch: request,
    platformUrl: 'https://platform.test', apiBaseUrl: 'https://agent.test', portalUrl: 'https://portal.test',
  });
  const [direct, registration] = hooks.auth.methods;
  assert.deepEqual(hooks.auth.methods.map(({ type, label }) => ({ type, label })), [
    { type: 'oauth', label: '手机号登录（推荐）' },
    { type: 'oauth', label: '注册并登录' },
    { type: 'api', label: 'API key（仅聚合）' },
  ]);
  const promptShape = prompts => prompts.map(({ type, key, message, placeholder, validate }) => ({
    type, key, message, placeholder, hasValidator: typeof validate === 'function',
  }));
  assert.deepEqual(promptShape(direct.prompts), promptShape(registration.prompts));
  assert.deepEqual(promptShape(registration.prompts), [{
    type: 'text', key: 'phone', message: '手机号', placeholder: '手机号', hasValidator: true,
  }]);

  const controller = new AbortController();
  t.after(() => controller.abort());
  const authorization = await registration.authorize({ phone: '13000000000' }, { signal: controller.signal });
  assert.equal(authorization.method, 'auto');
  assert.equal(calls[0].url.href, registrationUrl);
  const callback = authorization.callback('oauth-state');
  callback.catch(() => {});
  const verify = await postLoginLocal(authorization.url, '/verify', { ret: 0, ticket: 'captcha-ticket', randstr: 'captcha-randstr' });
  assert.equal(verify.status, 200);
  const loginResponse = await postLoginLocal(authorization.url, '/login', { code: '012345' });
  assert.equal(loginResponse.status, 200, await loginResponse.clone().text());
  const loginJson = await loginResponse.json();
  const result = await callback;
  assert.deepEqual(result.registration, {
    source: { url: registrationUrl, activityId: '2' },
    targetRef: 'fixture-inviter', status: 'bound',
    actualBoundRef: 'fixture-inviter', inviteeStatus: 'bound',
  });
  assert.equal(result.autoTasks, true);
  assert.equal(result.access, token);
  assert.equal(result.gatewayKey, undefined);
  const registrationCalls = calls.filter(call => call.url.pathname.startsWith('/platform-gateway/v1/activity/invite/'));
  assert.deepEqual(registrationCalls.map(call => call.url.pathname.split('/').at(-1)), ['ref', 'detail', 'bind', 'detail']);
  for (const localResponse of [await verify.clone().text(), JSON.stringify(loginJson)]) {
    assert.equal(localResponse.includes(token), false);
    assert.equal(localResponse.includes('captcha-ticket'), false);
    assert.equal(localResponse.includes('captcha-randstr'), false);
  }
});


test('旧账号用当前 JWT 读取 Sigma 可见目录，按模型协议转发并隔离每次调用', async () => {
  const auth = { type: 'oauth', uid: '42', access: 'jwt', gatewayKey: 'obsolete', autoTasks: false };
  const base = 'https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm';
  const calls = [];
  const hooks = await BohriumPlugin({}, { fetch: async (input, init) => {
    const req = new Request(input, init);
    assert.equal(req.headers.get('authorization'), `Bearer ${auth.access}`);
    assert.equal(new URL(req.url).search, '?tag=shrimp-brain-v2');
    if (req.method === 'GET') {
      assert.equal(req.url, `${base}/models?tag=shrimp-brain-v2`);
      return Response.json({ data: [
        { id: 'hidden', presentation: { visible: false } },
        { id: 'other', api: 'embedding', presentation: { visible: true } },
        { id: 'live', api: 'chat_completions', presentation: { visible: true }, context_window: 10000,
          max_output_tokens: 800, input: ['text', 'image'], reasoning_effort: 'high', reasoning_efforts: ['low', 'high'] },
        { id: 'native', api: 'responses', presentation: { visible: true } },
      ] });
    }
    const context = JSON.parse(Buffer.from(req.headers.get('x-scix-execution'), 'base64url'));
    calls.push({ url: req.url, body: await req.json(), context });
    return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  const models = await hooks.provider.models({}, { auth });
  assert.deepEqual(Object.keys(models), ['live', 'native']);
  assert.equal(models.live.api.npm, '@ai-sdk/openai-compatible');
  assert.equal(models.native.api.npm, '@ai-sdk/openai');
  assert.deepEqual(models.live.limit, { context: 10000, output: 800 });
  assert.equal(models.live.capabilities.input.image, true);
  assert.deepEqual(Object.keys(models.live.variants), ['low', 'high']);
  const loader = await hooks.auth.loader(async () => auth);
  assert.equal(loader.baseURL, base);
  auth.access = 'renewed';
  const chat = { model: 'live', messages: [{ role: 'user', content: '问题' }], stream: true };
  const res = await loader.fetch(`${base}/chat/completions`, { method: 'POST', body: JSON.stringify(chat) });
  assert.equal(await res.text(), 'data: [DONE]\n\n');
  const send = body => loader.fetch(new Request(`${base}/responses`, { method: 'POST', body: JSON.stringify(body) }));
  await send({ model: 'native', input: '另一个问题', stream: true, store: true });
  assert.equal((await send({ tools: [{ type: 'web_search' }] })).status, 400);
  assert.equal((await loader.fetch('https://other.invalid/responses')).status, 404);
  assert.deepEqual(calls.map(c => c.url), [`${base}/chat/completions?tag=shrimp-brain-v2`, `${base}/responses?tag=shrimp-brain-v2`]);
  assert.deepEqual(calls[0].body, chat);
  assert.equal(calls[0].context.question, '问题');
  assert.equal(calls[1].context.question, '另一个问题');
  assert.notEqual(calls[1].context.callId, calls[0].context.callId);
  assert.notEqual(calls[1].body.store, true);
});

test('Sigma 会话检查异常保留 HTTP 状态和业务码，不切换旧网关', async () => {
  const calls = [];
  const hooks = await BohriumPlugin({}, { fetch: async url => {
    calls.push(String(url));
    return Response.json({ code: 'SESSION_CHECK_UNAVAILABLE' }, { status: 503 });
  } });
  const auth = { type: 'oauth', access: 'jwt', gatewayKey: 'old' };
  await assert.rejects(hooks.provider.models({}, { auth }), {
    status: 503, code: 'SESSION_CHECK_UNAVAILABLE', message: /503.*SESSION_CHECK_UNAVAILABLE/,
  });
  assert.deepEqual(calls, ['https://www.bohrium.com/bohrapi/v1/sigma-search/api/v1/scix/llm/models?tag=shrimp-brain-v2']);
});

test('模型目录真实刷新并按 API 凭据隔离，旧模型不回填', async () => {
  let firstCatalog = [{ id: 'live-alpha', protocols: ['responses'] }];
  const hooks = await BohriumPlugin({ client: {} }, {
    gatewayUrl: 'https://gateway.example.invalid/v1',
    fetch: async (url, init) => {
      assert.equal(new URL(url).pathname, '/v1/models');
      const authorization = new Headers(init.headers).get('authorization');
      return Response.json({ data: authorization === 'Bearer key-a' ? firstCatalog : [{ id: 'live-beta', protocols: ['chat'] }] });
    },
  });
  const config = {};
  await hooks.config(config);
  assert.deepEqual(config.provider.bohrium.models, {});
  const provider = { models: {} };
  const first = await hooks.provider.models(provider, { auth: { type: 'api', key: 'key-a' } });
  assert.deepEqual(Object.keys(first), ['live-alpha']);
  firstCatalog = [{ id: 'live-gamma', protocols: ['responses'] }];
  const refreshed = await hooks.provider.models(provider, { auth: { type: 'api', key: 'key-a' } });
  assert.deepEqual(Object.keys(refreshed), ['live-gamma']);
  assert.equal(refreshed['live-alpha'], undefined);
  const other = await hooks.provider.models(provider, { auth: { type: 'api', key: 'key-b' } });
  assert.deepEqual(Object.keys(other), ['live-beta']);
  assert.equal(other['live-beta'].api.npm, '@ai-sdk/openai-compatible');
  const loader = await hooks.auth.loader(async () => ({ type: 'api', key: 'key-b' }));
  assert.equal(loader.baseURL, 'https://gateway.example.invalid/v1');
  assert.equal(other['live-beta'].api.url, loader.baseURL);
});

test('同账号并发任务合并且当日完成结果持久化', async () => {
  const store = accountStore({ type: 'oauth', uid: 'a', accountId: 'phone-a', access: 'a-token', gatewayKey: 'a-key', autoTasks: true });
  let resolveRun;
  const work = new Promise(resolve => { resolveRun = resolve; });
  let started;
  const didStart = new Promise(resolve => { started = resolve; });
  let runs = 0;
  const automate = _internal.createDailyAutomation(store.client, async () => { runs++; started(); return work; }, () => Date.UTC(2026, 11, 15));
  const first = automate(store.getAuth);
  await didStart;
  const second = automate(store.getAuth);
  resolveRun(emptyRun('2026-12-15'));
  await Promise.all([first, second]);
  await automate(store.getAuth);
  assert.equal(runs, 1);
  assert.equal((await store.getAuth()).lastAutomation.checkedOn, '2026-12-15');
  assert.deepEqual((await store.getAuth()).lastAutomation.cleanup.pending, []);
});

test('当日旧记录补查新手任务，保存结果后复用账号记录', async () => {
  const previous = emptyRun('2026-12-15');
  delete previous.newcomer;
  const store = accountStore({
    type: 'oauth', uid: 'a', access: 'token', autoTasks: true,
    lastAutomation: { ...previous, checkedOn: '2026-12-15' },
  });
  let runs = 0;
  const automate = _internal.createDailyAutomation(store.client, async () => {
    runs++;
    return emptyRun('2026-12-15');
  }, () => Date.UTC(2026, 11, 15));
  await automate(store.getAuth);
  await automate(store.getAuth);
  assert.equal(runs, 1);
  assert.equal((await store.getAuth()).lastAutomation.newcomer.state, 'inactive');
});

test('新手任务和清理各自完成后才复用当日缓存', async () => {
  const store = accountStore({ type: 'oauth', uid: 'a', access: 'token', autoTasks: true });
  let runs = 0;
  const automate = _internal.createDailyAutomation(store.client, async () => {
    runs++;
    return {
      ...emptyRun('2026-12-15'),
      newcomer: {
        state: runs === 1 ? 'active' : 'completed',
        tasks: [{ key: 'ai_tutor_asking', state: runs === 1 ? 'pending' : 'completed' }],
        stages: [],
        cleanup: { deleted: [], pending: runs === 2 ? [{ kind: 'session', id: 'owned-newcomer-session' }] : [] },
      },
    };
  }, () => Date.UTC(2026, 11, 15));
  await automate(store.getAuth);
  await automate(store.getAuth);
  await automate(store.getAuth);
  await automate(store.getAuth);
  assert.equal(runs, 3);
  assert.equal((await store.getAuth()).lastAutomation.newcomer.state, 'completed');
  assert.deepEqual((await store.getAuth()).lastAutomation.newcomer.cleanup.pending, []);
});

test('账号用量分别展示每日五项和新手七项，API 聚合保持零次自动任务请求', async () => {
  const payload = Buffer.from(JSON.stringify({ userId: '42', orgId: 0, exp: 4_102_444_800 })).toString('base64url');
  const store = accountStore({ type: 'oauth', uid: '42', accountId: '13000000000', access: `header.${payload}.signature`, gatewayKey: 'gateway-key', autoTasks: true });
  const requests = [];
  const hooks = await BohriumPlugin({ client: store.client }, {
    fetch: async (input, init = {}) => {
      const url = new URL(input);
      requests.push({ path: url.pathname, method: init.method ?? 'GET' });
      if (url.pathname.endsWith('/novice_task/list')) {
        assert.equal(new Headers(init.headers).get('X-Bohrium-Platform'), 'web');
        return Response.json({
          code: 0,
          data: {
            createTimeStamp: 2_100_000_000, taskDays: 7, isShowNoviceTask: true, isAllTaskDone: true,
            stageStatus: [{ done: 1 }, { done: 2 }, { done: 4 }],
            tasks: [
              'ai_tutor_asking', 'gpt_pro_asking_v2', 'follow_up_guide', 'save_to_note',
              'open_paper_detail', 'collect_paper', 'share_conversation',
            ].map(taskKey => ({ taskKey, taskNameZh: taskKey, taskStatus: 3, rewardPhoton: 0 })),
          },
        });
      }
      if (url.pathname.endsWith('/daily-task/list')) return Response.json({
        code: 0,
        data: {
          taskDate: '2026-12-15',
          list: [
            'bohrium_science_space_web', 'bohrium_science_space_client', 'bohrium_literature_reading',
            'bohrium_academic_writing', 'bohrium_science_space_app',
          ].map(taskKey => ({ taskKey, status: 1 })),
        },
      });
      if (url.pathname === '/portal-api/overview') return Response.json({ balances: { photon: 12997, balance_cny: 0 } });
      throw new Error(`Unexpected automation request ${url.pathname}`);
    },
  });
  const usage = await hooks.auth.usage(store.getAuth);
  assert.equal(usage.windows.find(item => item.name === '自动任务').display, '5/5 已完成');
  assert.equal(usage.windows.find(item => item.name === '新手任务').display, '7/7 已完成');
  assert.equal((await store.getAuth()).lastAutomation.newcomer.state, 'completed');
  await hooks.auth.usage(store.getAuth);
  assert.equal(requests.filter(item => item.path.endsWith('/novice_task/list')).length, 1);
  assert.equal(requests.filter(item => item.path.endsWith('/daily-task/list')).length, 1);
  const beforeApiUsage = requests.length;
  assert.deepEqual(await hooks.auth.usage(async () => ({ type: 'api', key: 'aggregate' })), { plan: 'API 聚合', windows: [] });
  assert.equal(requests.length, beforeApiUsage);
  assert.equal(requests.some(item => item.path.includes('/chat_agent') || item.path.endsWith('/novice_task/done')), false);

  const stored = await store.getAuth();
  store.replace({
    ...stored,
    autoTasks: false,
    lastAutomation: {
      ...stored.lastAutomation,
      newcomer: {
        ...stored.lastAutomation.newcomer,
        state: 'failed',
        tasks: stored.lastAutomation.newcomer.tasks.map((task, index) =>
          index === 0 ? { ...task, state: 'failed', status: 0, message: '研究问答等待重试' } : task),
      },
    },
  });
  const partial = await hooks.auth.usage(store.getAuth);
  assert.equal(partial.windows.find(item => item.name === '新手任务').display, '6/7 已完成');
  const partialAuth = await store.getAuth();
  store.replace({
    ...partialAuth,
    lastAutomation: {
      ...partialAuth.lastAutomation,
      newcomer: {
        ...partialAuth.lastAutomation.newcomer,
        message: '站点验证待完成',
        tasks: partialAuth.lastAutomation.newcomer.tasks.map(task => ({ ...task, state: 'pending', status: 0 })),
      },
    },
  });
  const verification = await hooks.auth.usage(store.getAuth);
  assert.equal(verification.windows.find(item => item.name === '新手任务').display, '0/7 已完成，站点验证待完成');
});

test('北京时间跨日后重新执行任务，保留网关密钥', async () => {
  let now = Date.UTC(2026, 11, 15, 15, 59);
  let runs = 0;
  const store = accountStore({ type: 'oauth', uid: 'a', access: 'token', gatewayKey: 'keep-key', autoTasks: true });
  const automate = _internal.createDailyAutomation(store.client, async () => { runs++; return emptyRun(_internal.beijingDate(now)); }, () => now);
  await automate(store.getAuth);
  now += 120_000;
  await automate(store.getAuth);
  assert.equal(runs, 2);
  assert.equal((await store.getAuth()).gatewayKey, 'keep-key');
  assert.equal((await store.getAuth()).lastAutomation.checkedOn, '2026-12-16');
});

test('两个账号各自执行任务并保存到各自作用域', async () => {
  const a = accountStore({ type: 'oauth', uid: 'a', access: 'token-a', autoTasks: true });
  const b = accountStore({ type: 'oauth', uid: 'b', access: 'token-b', autoTasks: true });
  const seen = [];
  const run = async auth => { seen.push(auth.uid); return emptyRun('2026-12-15'); };
  await Promise.all([
    _internal.createDailyAutomation(a.client, run, () => Date.UTC(2026, 11, 15))(a.getAuth),
    _internal.createDailyAutomation(b.client, run, () => Date.UTC(2026, 11, 15))(b.getAuth),
  ]);
  assert.deepEqual(seen.sort(), ['a', 'b']);
  assert.equal((await a.getAuth()).uid, 'a');
  assert.equal((await b.getAuth()).uid, 'b');
});

test('自动任务期间退出账号不会把旧结果写入新账号', async () => {
  const store = accountStore({ type: 'oauth', uid: 'a', access: 'a-token', autoTasks: true });
  let started;
  const didStart = new Promise(resolve => { started = resolve; });
  let finish;
  const work = new Promise(resolve => { finish = resolve; });
  const automate = _internal.createDailyAutomation(store.client, async () => { started(); return work; });
  const running = automate(store.getAuth);
  await didStart;
  store.replace({ type: 'oauth', uid: 'b', access: 'b-token', autoTasks: true });
  finish(emptyRun(_internal.beijingDate()));
  await running;
  assert.equal((await store.getAuth()).uid, 'b');
  assert.equal((await store.getAuth()).lastAutomation, undefined);
});

test('任务结果保存时沿用续期后的账号凭据', async () => {
  const initial = { type: 'oauth', uid: 'a', access: 'old-token', gatewayKey: 'key', autoTasks: true };
  const store = accountStore(initial);
  const automate = _internal.createDailyAutomation(store.client, async () => {
    store.replace({ ...initial, access: 'new-token' });
    return emptyRun(_internal.beijingDate());
  });
  await automate(store.getAuth);
  assert.equal((await store.getAuth()).access, 'new-token');
  assert.equal((await store.getAuth()).gatewayKey, 'key');
});

test('任务执行期间凭据续期可独立取得账号锁，保存时沿用新凭据', { timeout: 1000 }, async () => {
  const store = accountStore({ type: 'oauth', uid: 'a', access: 'old-token', gatewayKey: 'keep-key', autoTasks: true });
  let lockTail = Promise.resolve();
  store.client.auth.lock = (_request, fn) => {
    const work = lockTail.then(async () => fn(await store.getAuth()));
    lockTail = work.catch(() => {});
    return work;
  };
  let started;
  const didStart = new Promise(resolve => { started = resolve; });
  let finish;
  const work = new Promise(resolve => { finish = resolve; });
  const automate = _internal.createDailyAutomation(store.client, async () => { started(); return work; });
  const running = automate(store.getAuth);
  await didStart;
  await store.client.auth.lock({ path: { id: 'bohrium' } }, async stored => {
    await store.client.auth.set({ path: { id: 'bohrium' }, body: { ...stored, access: 'refreshed-token' } });
  });
  assert.equal((await store.getAuth()).access, 'refreshed-token');
  finish(emptyRun(_internal.beijingDate()));
  await running;
  assert.equal((await store.getAuth()).access, 'refreshed-token');
  assert.equal((await store.getAuth()).gatewayKey, 'keep-key');
  assert.equal((await store.getAuth()).lastAutomation.checkedOn, _internal.beijingDate());
});

test('失败的任务执行可重新发起，不记录为当日完成', async () => {
  let runs = 0;
  const store = accountStore({ type: 'oauth', uid: 'a', access: 'token', autoTasks: true });
  const automate = _internal.createDailyAutomation(store.client, async () => {
    if (++runs === 1) throw new Error('task service unavailable');
    return emptyRun(_internal.beijingDate());
  });
  await assert.rejects(automate(store.getAuth), /task service unavailable/);
  assert.equal((await store.getAuth()).lastAutomation, undefined);
  await automate(store.getAuth);
  assert.equal(runs, 2);
});

test('当日仍有任务会话待清理时继续执行，清理完成后复用结果', async () => {
  let runs = 0;
  const store = accountStore({ type: 'oauth', uid: 'a', access: 'token', autoTasks: true });
  const automate = _internal.createDailyAutomation(store.client, async () => {
    runs++;
    return {
      ...emptyRun('2026-12-15'),
      tasks: [{ key: 'client', state: 'completed' }],
      cleanup: runs === 1 ? { deleted: [], pending: ['owned-session'] } : { deleted: ['owned-session'], pending: [] },
    };
  }, () => Date.UTC(2026, 11, 15));
  await automate(store.getAuth);
  await automate(store.getAuth);
  await automate(store.getAuth);
  assert.equal(runs, 2);
  assert.deepEqual((await store.getAuth()).lastAutomation.cleanup.deleted, ['owned-session']);
  assert.deepEqual((await store.getAuth()).lastAutomation.cleanup.pending, []);
});

test('已领取但尚待确认的任务在当日继续复查，完成后停止重跑', async () => {
  let runs = 0;
  const store = accountStore({ type: 'oauth', uid: 'a', access: 'token', autoTasks: true });
  const automate = _internal.createDailyAutomation(store.client, async () => {
    runs++;
    return {
      ...emptyRun('2026-12-15'),
      tasks: [{ key: 'client', state: runs === 1 ? 'claimed' : 'completed', retryable: runs === 1 }],
    };
  }, () => Date.UTC(2026, 11, 15));
  await automate(store.getAuth);
  await automate(store.getAuth);
  await automate(store.getAuth);
  assert.equal(runs, 2);
  assert.equal((await store.getAuth()).lastAutomation.tasks[0].state, 'completed');
});

test('升级后自动补齐当日旧版 3/5 记录，完成后复用 5/5 结果', async () => {
  const keys = ['bohrium_science_space_web', 'bohrium_science_space_client', 'bohrium_literature_reading', 'bohrium_academic_writing', 'bohrium_science_space_app'];
  const today = '2026-12-15';
  const store = accountStore({
    type: 'oauth', uid: 'a', access: 'token', gatewayKey: 'keep-key', autoTasks: true,
    lastAutomation: {
      ...emptyRun(today), checkedOn: today,
      tasks: keys.map((key, index) => ({ key, state: index === 0 || index === 4 ? 'pending' : 'completed' })),
    },
  });
  let runs = 0;
  const automate = _internal.createDailyAutomation(store.client, async () => {
    runs++;
    return { ...emptyRun(today), tasks: keys.map(key => ({ key, state: 'completed' })) };
  }, () => Date.UTC(2026, 11, 15));
  const result = await automate(store.getAuth);
  assert.deepEqual(result.tasks.map(task => task.state), Array(5).fill('completed'));
  await automate(store.getAuth);
  assert.equal(runs, 1);
  assert.equal((await store.getAuth()).gatewayKey, 'keep-key');
});

test('资格等待记录复用当日状态，手动执行重新检查资格', async () => {
  const today = '2026-12-15';
  const store = accountStore({
    type: 'oauth', uid: 'a', access: 'token', autoTasks: true,
    lastAutomation: {
      ...emptyRun(today), checkedOn: today,
      tasks: [{ key: 'bohrium_literature_reading', state: 'claimed', eligibility: 'upgrade_required', retryable: false }],
    },
  });
  let runs = 0;
  const automate = _internal.createDailyAutomation(store.client, async () => {
    runs++;
    return { ...emptyRun(today), tasks: [{ key: 'bohrium_literature_reading', state: 'completed' }] };
  }, () => Date.UTC(2026, 11, 15));
  const cached = await automate(store.getAuth);
  assert.equal(cached.tasks[0].eligibility, 'upgrade_required');
  assert.equal(runs, 0);
  const refreshed = await automate(store.getAuth, { force: true });
  assert.equal(refreshed.tasks[0].state, 'completed');
  assert.equal(runs, 1);
});

function jwt(userId, expires) {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ userId, exp: expires })).toString('base64url')}.signature`;
}

test('续期将当前 JWT 交回官方刷新接口并保留账号附加信息', async () => {
  const now = Math.floor(Date.now() / 1000);
  const oldToken = jwt('a', now + 60);
  const newToken = jwt('a', now + 3600);
  const requests = [];
  const hooks = await BohriumPlugin({ client: {} }, { fetch: async (url, init) => {
    requests.push({ url: String(url), init });
    return Response.json({ code: 0, data: { token: newToken } });
  } });
  const result = await hooks.auth.refresh({ type: 'oauth', access: oldToken, refresh: oldToken, gatewayKey: 'key', uid: 'a' });
  assert.equal(result.access, newToken);
  assert.equal(result.refresh, newToken);
  assert.equal(result.expires, (now + 3600) * 1000);
  assert.equal(new Headers(requests[0].init.headers).get('authorization'), `Bearer ${oldToken}`);
  assert.deepEqual(JSON.parse(requests[0].init.body), { businessLine: 'bohrium', token: oldToken });
});

test('续期拒绝跨账号 JWT 和已撤销登录', async () => {
  const now = Math.floor(Date.now() / 1000);
  const oldToken = jwt('a', now + 60);
  const hooks = await BohriumPlugin({ client: {} }, { fetch: async () => Response.json({ code: 0, data: { token: jwt('b', now + 3600) } }) });
  await assert.rejects(hooks.auth.refresh({ type: 'oauth', access: oldToken, refresh: oldToken }), /账号/);
  const revoked = await BohriumPlugin({ client: {} }, { fetch: async () => Response.json({ code: 2100, message: 'expired' }) });
  await assert.rejects(revoked.auth.refresh({ type: 'oauth', access: oldToken }), error => error.signIn === 'expired');
});
