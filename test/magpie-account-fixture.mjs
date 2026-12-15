import { createServer } from 'node:http';
import { startMagpieFixture } from './magpie-fixture.mjs';

const phone = '13000000000';
const smsCode = '012345';
const oauthGatewayKey = 'fixture-oauth-gateway-key';
const token = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ userId: 42, orgId: 0, exp: 4102444800 })).toString('base64url')}.fixture`;
const agreements = [
  { key: 'payg_terms', title: '模型服务协议', version: 'fixture-1', url: 'https://example.invalid/payg' },
  { key: 'content_storage', title: '数据授权使用协议', version: 'fixture-1', url: 'https://example.invalid/storage' },
];
const taskKeys = [
  'bohrium_science_space_web',
  'bohrium_science_space_client',
  'bohrium_literature_reading',
  'bohrium_academic_writing',
  'bohrium_science_space_app',
];

async function requestBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString();
  return text ? JSON.parse(text) : undefined;
}

export async function startMagpieAccountFixture({ newcomer = false } = {}) {
  const modelFixture = await startMagpieFixture();
  const requests = [];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    const body = await requestBody(req);
    const record = status => requests.push({ method: req.method, path, status });
    const reply = (status, value) => {
      record(status);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(value));
    };

    if (path.startsWith('/v1/')) {
      const authorization = req.headers.authorization;
      if (authorization !== 'Bearer fixture-key' && authorization !== `Bearer ${oauthGatewayKey}`) {
        reply(401, { error: { message: 'fixture key required' } });
        return;
      }
      const upstream = await fetch(new URL(req.url, modelFixture.url), {
        method: req.method,
        headers: {
          authorization: 'Bearer fixture-key',
          ...(req.headers['content-type'] ? { 'content-type': req.headers['content-type'] } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      record(upstream.status);
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') ?? 'application/json',
      });
      res.end(Buffer.from(await upstream.arrayBuffer()));
      return;
    }

    if (req.method === 'POST' && path === '/api/captcha/encrypt_appid') {
      reply(200, { code: 0, data: { signAppIdStr: 'fixture-signed-app-id' } });
      return;
    }
    if (req.method === 'POST' && path === '/api/account/code/send_by_phone_v3') {
      reply(200, { code: 0, data: { accepted: true } });
      return;
    }
    if (req.method === 'POST' && path === '/api/account/v2/login/phone_code') {
      reply(200, { code: 0, data: { token } });
      return;
    }
    if (req.method === 'GET' && path === '/api/v1/auth/me') {
      reply(200, { userId: '42', phone });
      return;
    }
    if (req.method === 'GET' && path === '/portal-config') {
      reply(200, { payg_agreements: agreements });
      return;
    }
    if (path === '/portal-api/api-keys' && req.method === 'GET') {
      reply(200, { data: [] });
      return;
    }
    if (path === '/portal-api/api-keys' && req.method === 'POST') {
      reply(200, { id: 'fixture-magpie-key-id', name: 'Magpie', key: oauthGatewayKey });
      return;
    }
    if (req.method === 'GET' && path === '/portal-api/overview') {
      reply(200, { balances: { photon: 1000, balance_cny: 0 }, user_id: 42, org_id: 0, payg_enabled: true, plans: [] });
      return;
    }
    if (req.method === 'GET' && path === '/platform-gateway/v1/novice_task/list') {
      const visible = newcomer && req.headers['x-bohrium-platform'] === 'web';
      reply(200, {
        code: 0,
        data: {
          createTimeStamp: visible ? Math.floor(Date.now() / 1000) : 0,
          taskDays: 7,
          isShowNoviceTask: visible,
          isAllTaskDone: visible,
          stageStatus: visible ? [{ done: 1 }, { done: 2 }, { done: 4 }] : [],
          tasks: visible ? [
            'ai_tutor_asking', 'gpt_pro_asking_v2', 'follow_up_guide', 'save_to_note',
            'open_paper_detail', 'collect_paper', 'share_conversation',
          ].map(taskKey => ({ taskKey, taskNameZh: taskKey, taskStatus: 3, rewardPhoton: 0 })) : [],
        },
      });
      return;
    }
    if (req.method === 'POST' && path === '/platform-gateway/v1/daily-task/list') {
      reply(200, {
        code: 0,
        data: {
          taskDate: new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10),
          list: taskKeys.map((taskKey, index) => ({
            taskKey,
            titleZh: `Fixture task ${index + 1}`,
            status: 1,
            rewardAmount: 10,
          })),
        },
      });
      return;
    }
    if (req.method === 'GET' && path === '/__fixture/stats') {
      const count = pathname => requests.filter(request => request.path === pathname).length;
      reply(200, {
        requestCount: requests.length,
        taskListCallCount: count('/platform-gateway/v1/daily-task/list'),
        scientificChatCallCount: count('/api/v1/chat'),
        responseCallCount: count('/v1/responses'),
        responseStatuses: requests.filter(request => request.path === '/v1/responses').map(request => request.status),
        routeCalls: requests.map(({ method, path, status }) => ({ method, path, status })),
      });
      return;
    }
    reply(404, { message: 'fixture route not found' });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let closePromise;
  return {
    url: baseUrl,
    options: {
      gatewayUrl: `${baseUrl}/v1`,
      portalUrl: baseUrl,
      platformUrl: baseUrl,
      apiBaseUrl: baseUrl,
      platformGatewayUrl: baseUrl,
      webUrl: baseUrl,
      cloudBrainUrl: baseUrl,
      communityUrl: baseUrl,
    },
    requests,
    async stats() {
      const response = await fetch(`${baseUrl}/__fixture/stats`);
      return response.json();
    },
    close() {
      if (closePromise) return closePromise;
      closePromise = Promise.all([
        new Promise((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve());
          server.closeAllConnections();
        }),
        modelFixture.close(),
      ]);
      return closePromise;
    },
  };
}

export const magpieAccountFixtureValues = Object.freeze({ phone, smsCode, taskKeys });
