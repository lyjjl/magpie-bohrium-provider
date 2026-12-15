
const publisher = 'bohrium-user-community';
const taskDefinitions = [
  ['bohrium_science_space_web', '科学空间 Web 端'],
  ['bohrium_science_space_client', '科学空间客户端'],
  ['bohrium_literature_reading', '文献阅读'],
  ['bohrium_academic_writing', '学术写作'],
  ['bohrium_science_space_app', '科学空间 App 端'],
];
const readerExampleTitle = 'The Materials Project';

function beijingDate() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function apiUrl(base, path) {
  return new URL(path, `${base.replace(/\/$/u, '')}/`).href;
}

function numericIdentity(value, positive = false) {
  const number = typeof value === 'string' && /^\d+$/u.test(value.trim())
    ? Number(value.trim())
    : value;
  return Number.isSafeInteger(number) && number >= (positive ? 1 : 0) ? number : null;
}

function queryIdentity(token) {
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  const identity = payload.identity ?? payload;
  const userId = numericIdentity(identity.userId ?? payload.userId, true);
  const orgId = numericIdentity(identity.orgId ?? payload.orgId);
  if (userId === null || orgId === null) throw new Error('登录身份未提供可用 userId/orgId');
  return { userId, orgId };
}

async function jsonRequest(fetcher, url, { signal, body, method, headers } = {}) {
  const response = await fetcher(url, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    ...(signal === undefined ? {} : { signal }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`${new URL(url).pathname} HTTP ${response.status}`);
  return { response, data };
}

function readerData(response) {
  if (response?.code !== 0) throw new Error(`Reader API code ${response?.code ?? 'unknown'}`);
  return response.data;
}

function stateFromStatus(status) {
  if (status === 1) return 'completed';
  if (status === 0) return 'claimed';
  if (status === -1) return 'pending';
  return 'unknown';
}

function reportableQueryId(response, data) {
  if (!response.ok || !response.headers.get('content-type')?.toLowerCase().includes('application/json')) return null;
  if (typeof data?.error === 'string' && data.error) return null;
  for (const key of ['queryId', 'guidanceId', 'queueItemId', 'workflowId']) {
    if (typeof data?.[key] === 'string' && data[key]) return data[key];
  }
  return null;
}

export class BohriumTasks {
  constructor({
    token,
    fetch = globalThis.fetch,
    platformGatewayUrl = 'https://platform-gateway.dp.tech',
    cloudBrainUrl = 'https://sb-cloud.dp.tech',
    apiBaseUrl = 'https://agent.bohrium.com',
    communityUrl = 'https://club.bohrium.com',
  } = {}) {
    this.token = token;
    this.fetch = fetch;
    this.platformGatewayUrl = platformGatewayUrl;
    this.cloudBrainUrl = cloudBrainUrl;
    this.apiBaseUrl = apiBaseUrl;
    this.communityUrl = communityUrl;
  }

  async run({ signal, pendingSessions = [] } = {}) {
    const cleanup = { deleted: [], pending: [] };
    const sessions = new Set();
    const workflows = new Set();
    const workflowOwners = new Map();
    const cancellationFailures = new Map();
    const tasks = new Map(taskDefinitions.map(([key, title]) => [key, { key, title, state: 'unknown' }]));
    let date = beijingDate();
    let taskList = [];
    let identity;
    let refreshAfterEvent = false;

    const authorizedRequest = (base, path, options = {}) => jsonRequest(
      this.fetch,
      apiUrl(base, path),
      {
        ...options,
        headers: {
          Authorization: `Bearer ${this.token}`,
          ...(options.headers ?? {}),
        },
      },
    );
    const readTaskList = async (requestSignal) => {
      const { data } = await authorizedRequest(this.platformGatewayUrl, '/platform-gateway/v1/daily-task/list', {
        method: 'POST',
        body: { publisher },
        signal: requestSignal,
      });
      if (data?.code !== 0 || !Array.isArray(data.data?.list)) throw new Error('每日任务列表响应格式无效');
      date = data.data.taskDate ?? date;
      taskList = data.data.list;
      for (const [key, result] of tasks) {
        const item = taskList.find(task => task.taskKey === key);
        if (!item) {
          result.state = 'unknown';
          result.message = '每日任务列表当前未返回此任务。';
          continue;
        }
        result.title = item.titleZh ?? result.title;
        result.state = stateFromStatus(item.status);
        if (result.state === 'completed') {
          delete result.retryable;
          delete result.eligibility;
        }
        if (typeof item.rewardAmount === 'number') result.reward = item.rewardAmount;
      }
      return taskList;
    };
    const updateMessage = (key, message) => {
      const result = tasks.get(key);
      if (result) result.message = message;
    };
    const removeSession = async sessionId => {
      const endpoints = [this.cloudBrainUrl, this.apiBaseUrl];
      const results = await Promise.all(endpoints.map(async base => {
        try {
          const { data } = await authorizedRequest(base, '/api/v1/sessions', {
            method: 'DELETE',
            body: { sessionIds: [sessionId] },
            signal: AbortSignal.timeout(5000),
          });
          return Number.isInteger(data?.deleted) && data.deleted >= 0 && data.deleted <= 1;
        } catch {
          return false;
        }
      }));
      (results.every(Boolean) ? cleanup.deleted : cleanup.pending).push(sessionId);
    };
    const openReaderExample = async () => {
      const { data: rawExamples } = await authorizedRequest(this.cloudBrainUrl, '/api/v1/scix/reader/examples', { signal });
      const examples = readerData(rawExamples)?.items;
      if (!Array.isArray(examples)) throw new Error('Reader 示例列表响应格式无效');
      const example = examples.find(item => item.title === readerExampleTitle);
      if (!example?.caseId) throw new Error('Reader 示例目录未返回 Materials Project 条目');
      const { data: rawOpened } = await authorizedRequest(this.cloudBrainUrl, `/api/v1/scix/reader/examples/${encodeURIComponent(example.caseId)}/open`, {
        body: {},
        signal,
      });
      const entryId = readerData(rawOpened)?.entryId;
      if (!entryId) throw new Error('Reader 示例未返回 entryId');
      const query = new URLSearchParams({ entryId });
      const { data: rawEntries } = await authorizedRequest(this.cloudBrainUrl, `/api/v1/scix/reader/entries?${query}`, { signal });
      const entry = readerData(rawEntries)?.items?.find(item => item.id === entryId);
      if (!entry || entry.source?.kind !== 'knowledge_base') throw new Error('Reader 示例条目未确认 knowledge_base 来源');
      const { data: rawStatus } = await authorizedRequest(this.cloudBrainUrl, `/api/v1/scix/reader/entries/${encodeURIComponent(entryId)}/document?status=1`, { signal });
      const status = readerData(rawStatus);
      if (status?.kind !== 'ready') {
        const error = new Error(`Reader 示例解析状态为 ${status?.kind ?? 'unknown'}`);
        error.retryable = status?.kind !== 'upgrade_required';
        if (status?.kind === 'upgrade_required') error.eligibility = status.kind;
        throw error;
      }
      return entryId;
    };
    const cancelWorkflow = async workflowId => {
      try {
        const { data } = await authorizedRequest(this.cloudBrainUrl, `/api/v1/chat/${encodeURIComponent(workflowId)}/cancel`, {
          body: { source: 'api_request' },
        });
        if (data?.success !== true) throw new Error('工作流取消响应未确认 success=true');
        workflows.delete(workflowId);
        cancellationFailures.delete(workflowId);
      } catch (error) {
        cancellationFailures.set(workflowId, errorMessage(error));
      }
    };
    const submitChat = async ({ sessionId, text, readerEntryId, requestSignal, taskKey }) => {
      const body = { agentId: 'default', sessionId, text, ...(readerEntryId ? { readerEntryId } : {}) };
      if (taskKey === 'bohrium_science_space_app') body.distributionAppId = 'app';
      const path = taskKey === 'bohrium_science_space_web'
        ? '/api/v1/chat?historyCapabilities=sessionForkHistoryV1'
        : '/api/v1/chat';
      const { response, data } = await authorizedRequest(this.cloudBrainUrl, path, {
        body,
        signal: requestSignal,
        headers: { 'Idempotency-Key': crypto.randomUUID() },
      });
      if (typeof data?.workflowId === 'string' && data.workflowId) {
        workflows.add(data.workflowId);
        workflowOwners.set(data.workflowId, taskKey);
      }
      if (data?.sessionId && data.sessionId !== sessionId) throw new Error('对话响应的 sessionId 与本次请求不一致');
      const queryId = reportableQueryId(response, data);
      if (!queryId) throw new Error('对话响应尚待可上报的查询标识');
      return { workflowId: data.workflowId, queryId };
    };
    const acceptedTaskKeys = new Set();
    const reportAcceptedQuery = async (queryId, taskKey, requestSignal) => {
      const event = {
        ...identity,
        queryId,
        queryTime: Math.floor(Date.now() / 1000),
        eventKey: `${identity.userId}:${identity.orgId}:${queryId}`,
        task_key: taskKey,
      };
      if (taskKey !== 'bohrium_science_space_web' && taskKey !== 'bohrium_science_space_app') event.distributionAppId = 'pc';
      const { response } = await authorizedRequest(this.cloudBrainUrl, '/api/v1/query-events', {
        body: event,
        signal: requestSignal,
      });
      if (!response.ok) throw new Error(`查询事件 HTTP ${response.status}`);
      acceptedTaskKeys.add(taskKey);
      refreshAfterEvent = true;
    };
    const executeQuestion = async (taskKey, text, readerEntryId, existingSessionId) => {
      const sessionId = existingSessionId ?? crypto.randomUUID();
      if (!existingSessionId) sessions.add(sessionId);
      const { workflowId, queryId } = await submitChat({ sessionId, text, readerEntryId, requestSignal: signal, taskKey });
      await reportAcceptedQuery(queryId, taskKey, signal);
      if (workflowId) await cancelWorkflow(workflowId);
    };
    const errorMessage = error => signal?.aborted ? '操作已中止。' : error instanceof Error ? error.message : String(error);

    for (const sessionId of pendingSessions) await removeSession(sessionId);

    try {
      await readTaskList(signal);
      identity = queryIdentity(this.token);
      for (const [key] of taskDefinitions) {
        const item = taskList.find(task => task.taskKey === key);
        if (!item || item.status === 1) continue;
        if (signal?.aborted) break;
        try {
          if (item.status === -1) {
            const { data } = await authorizedRequest(this.platformGatewayUrl, '/platform-gateway/v1/daily-task/claim', {
              body: { publisher, taskKey: key },
              signal,
            });
            if (data?.code !== 0) throw new Error(`任务领取业务码 ${data?.code ?? 'unknown'}`);
            await readTaskList(signal);
          }
          if (tasks.get(key).state !== 'claimed') continue;
          if (key === 'bohrium_literature_reading') {
            const readerEntryId = await openReaderExample();
            await executeQuestion(key, '结合 The Materials Project 科学空间阅读示例，说明该项目如何组织计算材料性质并支持候选化合物筛选，同时指出与实验对照时应关注的限制。', readerEntryId);
          } else if (key === 'bohrium_academic_writing') {
            await executeQuestion(key, '请为一篇关于 Materials Project 如何利用第一性原理计算加速材料发现的研究论文撰写约 150 字中文摘要，包含研究背景、方法、主要贡献与适用边界。');
          } else if (key === 'bohrium_science_space_web') {
            await executeQuestion(key, '请说明密度泛函理论中交换关联泛函的常见近似，以及选择泛函时应比较的科学依据。');
          } else if (key === 'bohrium_science_space_app') {
            await executeQuestion(key, '请解释材料高通量计算中形成能和凸包距离分别衡量什么，以及二者在稳定性筛选中的关系。');
          } else {
            await executeQuestion(key, '请解释 Materials Project 如何结合第一性原理计算与材料数据库帮助研究者筛选候选化合物，并说明计算结果与实验测量之间需要比较的关键因素。');
          }
        } catch (error) {
          const result = tasks.get(key);
          updateMessage(key, errorMessage(error));
          result.retryable = error.retryable !== false;
          if (error.eligibility) result.eligibility = error.eligibility;
          if (signal?.aborted) break;
        }
      }
      if (refreshAfterEvent) {
        try {
          await readTaskList(signal);
        } catch (error) {
          if (!taskList.length) throw error;
        }
        for (const key of acceptedTaskKeys) {
          const result = tasks.get(key);
          if (result.state === 'completed') {
            delete result.retryable;
            delete result.eligibility;
          } else {
            result.retryable = true;
            result.message ??= '查询事件已接受，任务列表尚未确认完成。';
          }
        }
      }
    } catch (error) {
      for (const result of tasks.values()) {
        if (result.state === 'unknown') result.state = 'failed';
        result.message ??= errorMessage(error);
      }
    } finally {
      for (const workflowId of workflows) await cancelWorkflow(workflowId);
      for (const sessionId of sessions) await removeSession(sessionId);
      for (const [workflowId, message] of cancellationFailures) {
        const taskKey = workflowOwners.get(workflowId);
        const result = tasks.get(taskKey);
        if (result) result.message = [result.message, `工作流 ${workflowId}：${message}`].filter(Boolean).join(' ');
      }
    }

    const results = [...tasks.values()];
    return {
      date,
      tasks: results,
      checkin: {
        outcome: 'inactive',
        message: '签到接口当前没有可核对的协议证据；每日任务奖励单独按任务状态记录。',
      },
      cleanup,
    };
  }
}
