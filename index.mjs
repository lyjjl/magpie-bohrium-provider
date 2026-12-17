import { BohriumGateway, SIGMA_URL, toMagpieModels } from './src/gateway.mjs';

const PROVIDER = 'bohrium';

function beijingDate(now = Date.now()) {
  return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function identity(auth) {
  return String(auth.uid ?? auth.accountId);
}

function createDailyAutomation(client, execute, now = Date.now) {
  const pending = new Map();
  return async function run(getAuth, { force = false, signal } = {}) {
    const auth = await getAuth();
    if (auth?.type !== 'oauth' || (auth.autoTasks === false && !force)) return;
    const account = identity(auth);
    if (pending.has(account)) return pending.get(account);
    const work = (async () => {
      const current = await getAuth();
      if (current?.type !== 'oauth' || identity(current) !== account || (current.autoTasks === false && !force)) return;
      const today = beijingDate(now());
      const previous = current.lastAutomation;
      const newcomer = previous?.newcomer;
      const newcomerSettled = newcomer && ['inactive', 'expired', 'completed'].includes(newcomer.state) &&
        !newcomer.cleanup?.pending?.length;
      if (!force && previous?.checkedOn === today && newcomerSettled && !previous.cleanup?.pending?.length &&
          !previous.tasks?.some(task => task.retryable || (task.state !== 'completed' && !task.eligibility)) && previous.checkin?.outcome !== 'failed') return previous;
      const result = await execute(current, { signal });
      return client.auth.lock({ path: { id: PROVIDER } }, async stored => {
        const latest = stored ?? await getAuth();
        if (latest?.type === 'oauth' && identity(latest) === account) {
          const record = { ...result, checkedOn: today };
          await client.auth.set({ path: { id: PROVIDER }, body: { ...latest, lastAutomation: record } });
          return record;
        }
        return result;
      });
    })();
    pending.set(account, work);
    try {
      return await work;
    } finally {
      pending.delete(account);
    }
  };
}

function claims(token) {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
}

function userId(payload) {
  return String(payload.identity?.userId ?? payload.userId ?? payload.sub);
}

function accountGateway(auth, options) {
  return new BohriumGateway({
    token: auth.type === 'oauth' ? auth.access : undefined,
    key: auth.type === 'api' ? auth.key : undefined,
    sigmaUrl: auth.type === 'oauth' ? options.sigmaUrl ?? SIGMA_URL : undefined,
    portalUrl: options.portalUrl,
    baseUrl: options.gatewayUrl,
    fetch: options.fetch ?? globalThis.fetch,
  });
}

export default async function BohriumPlugin({ client, magpie } = {}, options = {}) {
  const request = options.fetch ?? globalThis.fetch;
  const runTasks = createDailyAutomation(client, async (auth, { signal }) => {
    const { BohriumTasks } = await import('./src/tasks.mjs');
    const { BohriumNewcomerTasks } = await import('./src/newcomer.mjs');
    const newcomer = await new BohriumNewcomerTasks({
      token: auth.access,
      fetch: request,
      webUrl: options.webUrl,
      platformGatewayUrl: options.platformGatewayUrl,
    }).run({ signal, pendingCleanup: auth.lastAutomation?.newcomer?.cleanup?.pending ?? [] });
    const daily = await new BohriumTasks({
      token: auth.access,
      fetch: request,
      platformGatewayUrl: options.platformGatewayUrl,
      cloudBrainUrl: options.cloudBrainUrl,
      apiBaseUrl: options.apiBaseUrl,
      communityUrl: options.communityUrl,
    }).run({ signal, pendingSessions: auth.lastAutomation?.cleanup?.pending ?? [] });
    return { ...daily, newcomer };
  });

  const log = error => client.app?.log?.({ body: {
    service: 'bohrium', level: 'warn', message: `自动任务：${error.message}`,
  } });

  return {
    config: async config => {
      config.provider ??= {};
      config.provider[PROVIDER] ??= {
        name: '玻尔科学空间',
        npm: '@ai-sdk/openai',
        api: options.sigmaUrl ?? SIGMA_URL,
        models: {},
      };
    },
    auth: {
      provider: PROVIDER,
      methods: [
        ...[false, true].map(register => ({
          type: 'oauth',
          label: register ? '注册并登录' : '手机号登录（推荐）',
          prompts: [{
            type: 'text', key: 'phone', message: '手机号', placeholder: '手机号',
            validate: value => /^\+?\d{7,15}$/.test(value.trim()) ? undefined : '请输入有效手机号',
          }],
          async authorize(inputs, { signal } = {}) {
            const { beginAccountLogin } = await import('./src/plugin-login.mjs');
            const login = await beginAccountLogin({
              phone: inputs.phone.trim(), register, signal,
              registrationUrl: options.registrationUrl,
              platformUrl: options.platformUrl,
              apiBaseUrl: options.apiBaseUrl,
              platformGatewayUrl: options.platformGatewayUrl,
              fetch: request,
            });
            return {
              url: login.url,
              instructions: register ? '在本地页面完成图形验证与短信注册。' : '在本地页面完成图形验证与短信登录。',
              method: 'auto',
              callback: login.callback,
            };
          },
        })),
        { type: 'api', label: 'API key（仅聚合）', placeholder: '粘贴模型网关 API key' },
      ],
      async loader(getAuth) {
        const auth = await getAuth();
        if (!auth) return {};
        if (auth.type === 'oauth') void runTasks(getAuth).catch(log);
        return {
          baseURL: accountGateway(auth, options).baseUrl,
          apiKey: auth.type === 'api' ? auth.key : 'bohrium-session',
          async fetch(input, init) {
            const current = await getAuth();
            if (!current) return Response.json({ error: { message: '请登录玻尔账号或填写 API key', type: 'authentication_error' } }, { status: 401 });
            return accountGateway(current, options).fetch(input, init);
          },
        };
      },
      refreshLead: 5 * 60 * 1000,
      async refresh(auth) {
        if (auth.type !== 'oauth') return;
        const token = auth.refresh || auth.access;
        const response = await request(new URL('/platform-gateway/v1/account/refresh_token', options.webUrl ?? 'https://www.bohrium.com'), {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ businessLine: 'bohrium', token }),
          signal: AbortSignal.timeout(15_000),
        });
        const result = await response.json();
        if (response.status === 401 || response.status === 403 || [2100, 180001].includes(Number(result.code))) {
          throw Object.assign(new Error('请重新登录玻尔账号'), { signIn: 'expired' });
        }
        if (!response.ok || result.code !== 0) throw new Error(result.message ?? result.msg ?? `登录续期返回 HTTP ${response.status}`);
        const renewed = result.data.token;
        const next = claims(renewed);
        const previous = claims(token);
        if (userId(next) !== userId(previous)) throw new Error('续期凭据的账号与当前账号不一致');
        const expires = next.exp * 1000;
        if (!(expires > Date.now() && expires > previous.exp * 1000)) throw new Error('续期响应尚未提供更新的有效期');
        return { access: renewed, refresh: renewed, expires };
      },
      async usage(getAuth) {
        let auth = await getAuth();
        if (auth?.type !== 'oauth') return { plan: 'API 聚合', windows: [] };
        let automationError;
        try {
          await runTasks(getAuth);
        } catch (error) {
          automationError = error.message;
        }
        auth = await getAuth();
        if (auth?.type !== 'oauth') return { plan: 'API 聚合', windows: [] };
        const overview = await accountGateway(auth, options).overview();
        const windows = [];
        if (overview.balances?.photon != null) windows.push({
          name: '光子', balance: Number(overview.balances.photon), unit: '光子',
        });
        if (overview.balances?.balance_cny != null) windows.push({
          name: '账户余额', display: `¥${overview.balances.balance_cny}`, aside: true,
        });
        const automation = auth.lastAutomation;
        if (automation || automationError) {
          const tasks = automation?.tasks ?? [];
          const completed = tasks.filter(task => task.state === 'completed' || task.state === 1).length;
          windows.push({
            name: '自动任务', aside: true,
            display: automationError ?? `${completed}/${tasks.length} 已完成${automation.cleanup?.pending?.length ? '，会话清理待重试' : ''}`,
          });
        }
        const newcomer = automation?.newcomer;
        if (newcomer?.tasks?.length || newcomer?.state === 'failed') {
          const completed = newcomer.tasks.filter(task => task.state === 'completed').length;
          windows.push({
            name: '新手任务', aside: true,
            display: `${completed}/${newcomer.tasks.length} 已完成${newcomer.state === 'failed' && newcomer.message ? `，${newcomer.message}` : ''}${newcomer.state === 'expired' ? '，活动已结束' : ''}${newcomer.cleanup?.pending?.length ? '，任务清理待重试' : ''}`,
          });
        }
        return {
          plan: '账号登录', user: auth.accountId, windows,
          actions: magpie?.cardActions ? [
            { id: 'run-tasks', label: '执行任务' },
            { id: 'open-tasks', label: '任务详情' },
          ] : undefined,
        };
      },
      async checkin(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== 'oauth') return { outcome: 'ineligible', message: 'API 聚合模式' };
        const result = await runTasks(getAuth);
        return result?.checkin ?? { outcome: 'inactive', message: '自动任务已关闭' };
      },
      async action(getAuth, _provider, { id, signal }) {
        if (id === 'open-tasks') return { url: 'https://club.bohrium.com/' };
        if (id === 'run-tasks') {
          const result = await runTasks(getAuth, { force: true, signal });
          const completed = result.tasks.filter(task => task.state === 'completed' || task.state === 1).length;
          const newcomer = result.newcomer;
          const newcomerCompleted = newcomer.tasks.filter(task => task.state === 'completed').length;
          const newcomerProgress = newcomer.tasks.length ? `，新手任务 ${newcomerCompleted}/${newcomer.tasks.length}` : '';
          const pending = (result.cleanup?.pending?.length ?? 0) + (newcomer.cleanup?.pending?.length ?? 0);
          return { message: `${completed}/${result.tasks.length} 项每日任务已完成${newcomerProgress}${pending ? `，${pending} 项清理待重试` : '，任务清理已完成'}` };
        }
      },
    },
    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        if (!auth) return provider.models;
        const gateway = accountGateway(auth, options);
        return toMagpieModels(await gateway.models(), { baseUrl: gateway.baseUrl });
      },
    },
  };
}

export const _internal = { beijingDate, createDailyAutomation };
