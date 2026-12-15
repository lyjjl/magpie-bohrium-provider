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
const emptyRun = date => ({ date, tasks: [], checkin: { outcome: 'inactive' }, cleanup: { deleted: [], pending: [] } });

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
  assert.equal(config.provider.bohrium.api, 'https://open.bohrium.com/openapi/model-gateway/v1');
  const existing = { provider: { bohrium: { name: '本机玻尔', models: { mine: { name: '自选模型' } } } } };
  await hooks.config(existing);
  assert.equal(existing.provider.bohrium.models.mine.name, '自选模型');
  assert.equal(existing.provider.bohrium.name, '本机玻尔');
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
      date: '2026-12-15',
      tasks: [{ key: 'client', state: 'completed' }],
      checkin: { outcome: 'inactive' },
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
      date: '2026-12-15',
      tasks: [{ key: 'client', state: runs === 1 ? 'claimed' : 'completed', retryable: runs === 1 }],
      checkin: { outcome: 'inactive' },
      cleanup: { deleted: [], pending: [] },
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
