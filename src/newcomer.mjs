import { NativeResearchChat } from './newcomer-chat.mjs';
import { NativeResearchContent } from './newcomer-content.mjs';

const sigma = '/bohrapi/v1/sigma-search';
const library = '/bohrapi/v1/literature-sage';
const phoneLoginParams = Buffer.from('{"loginSource":"phone_code","utmSource":""}').toString('base64');
const titles = {
  ai_tutor_asking: 'AI 导师提问',
  gpt_pro_asking_v2: 'Pro 提问',
  follow_up_guide: '继续追问',
  save_to_note: '保存到笔记',
  open_paper_detail: '查看文献详情',
  collect_paper: '收藏文献',
  share_conversation: '分享对话',
};
const taskKeys = Object.keys(titles);

function serverState(key, status) {
  if (!Object.hasOwn(titles, key)) return 'unknown';
  if (status === 0) return 'pending';
  return [1, 2, 3].includes(status) ? 'completed' : 'unknown';
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

export class BohriumNewcomerTasks {
  constructor({ token, fetch = globalThis.fetch, webUrl = 'https://www.bohrium.com', platformGatewayUrl = 'https://platform-gateway.dp.tech' } = {}) {
    this.token = token;
    this.fetch = fetch;
    this.webUrl = webUrl;
    this.platformGatewayUrl = platformGatewayUrl;
  }

  async run({ signal, pendingCleanup = [], taskKeys: selectedTaskKeys = taskKeys } = {}) {
    const cleanup = { deleted: [], pending: [] };
    const owned = new Map();
    const own = resource => owned.set(JSON.stringify(resource), resource);
    const actionErrors = new Map();
    const attempted = new Set();
    let list;
    let tasks = [];
    let state = 'failed';
    let message;
    let expiresAt;
    let conversation;
    const requestId = crypto.randomUUID();

    const rawRequest = (base, path, { method, body, headers, signal: requestSignal } = {}) => this.fetch(new URL(path, `${base.replace(/\/$/u, '')}/`), {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/json, text/plain, */*',
        'X-Bohrium-Platform': 'web',
        'X-Bohrium-Params': phoneLoginParams,
        'Content-Language': 'zh-cn',
        Uexid: requestId,
        Uexidchannel: 'pc',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(requestSignal === undefined ? {} : { signal: requestSignal }),
    });
    const jsonRequest = async (base, path, options) => {
      const response = await rawRequest(base, path, options);
      const text = await response.text();
      let result;
      try { result = JSON.parse(text); } catch {
        if (text.includes('aliyun_waf_')) {
          const error = new Error(response.ok ? '站点验证待完成' : `站点安全校验 HTTP ${response.status}`);
          error.name = 'SiteVerificationRequired';
          throw error;
        }
        throw new Error(`${path} HTTP ${response.status}，等待 JSON 响应`);
      }
      if (!response.ok || result?.code !== 0) throw new Error(`${path} HTTP ${response.status}，业务码 ${result?.code ?? 'unknown'}${result?.message || result?.msg ? `：${result.message ?? result.msg}` : ''}`);
      return result.data;
    };
    const request = (path, options) => jsonRequest(this.webUrl, path, options);
    const readList = async requestSignal => {
      list = await jsonRequest(this.platformGatewayUrl, '/platform-gateway/v1/novice_task/list?scene=novice_task_membership', { signal: requestSignal });
      if (!Array.isArray(list?.tasks)) throw new Error('新手任务目录响应等待 tasks 数组');
      expiresAt = list.createTimeStamp > 0
        ? (list.createTimeStamp + (list.taskDays ?? 7) * 86400) * 1000
        : undefined;
      tasks = list.tasks.map(item => {
        const task = {
          key: item.taskKey,
          title: item.taskNameZh ?? item.taskNameEn ?? titles[item.taskKey] ?? item.taskKey,
          state: serverState(item.taskKey, item.taskStatus),
          status: item.taskStatus,
          ...(typeof item.rewardPhoton === 'number' ? { rewardPhoton: item.rewardPhoton } : {}),
        };
        if (task.state === 'pending' && actionErrors.has(task.key)) {
          task.state = 'failed';
          task.message = actionErrors.get(task.key);
          task.retryable = true;
        } else if (task.state === 'pending' && attempted.has(task.key)) {
          task.message = '原生操作已提交，等待任务目录确认。';
          task.retryable = true;
        }
        return task;
      });
    };
    const catalogState = () => {
      const known = tasks.filter(task => Object.hasOwn(titles, task.key));
      if (list.isAllTaskDone === true || (known.length && known.every(task => task.state === 'completed'))) return 'completed';
      if (expiresAt !== undefined && expiresAt <= Date.now()) return 'expired';
      if (!list.isShowNoviceTask || !list.tasks.length) return 'inactive';
      return 'active';
    };
    const remove = async resource => {
      const requestSignal = AbortSignal.timeout(5000);
      if (resource.kind === 'session') {
        await request(`${sigma}/api/v3/session/delete`, { body: { sessionId: resource.sessionId }, signal: requestSignal });
      } else if (resource.kind === 'share') {
        await request(`${sigma}/api/v3/session/${encodeURIComponent(resource.sessionId)}/share`, { method: 'PUT', body: { share: false }, signal: requestSignal });
      } else if (resource.kind === 'question') {
        await request(`${sigma}/api/v1/ai_search/questions/${encodeURIComponent(resource.questionId)}/cancel`, { method: 'POST', signal: requestSignal });
      } else if (resource.kind === 'note') {
        await request(`${library}/api/v1/notebook/note/delete`, { body: { noteNodeIds: [resource.noteNodeId] }, signal: requestSignal });
      } else if (resource.kind === 'favorite') {
        const paper = { paperId: resource.paperId, publicationId: resource.publicationId, paperType: resource.paperType };
        const current = await request(`${library}/api/v1/favorite/paper/folders`, { body: paper, signal: requestSignal });
        if (!Array.isArray(current?.parentIds)) throw new Error('收藏目录响应等待 parentIds');
        const parentIds = current.parentIds.filter(id => !resource.addedParentIds.includes(id));
        if (parentIds.length !== current.parentIds.length) {
          await request(`${library}/api/v1/favorite/paper/set`, { body: { ...paper, parentIds }, signal: requestSignal });
        }
      } else {
        throw new Error(`待清理资源类型 ${resource.kind}`);
      }
    };
    const clean = async resources => {
      const blockedSessions = new Set();
      const sorted = [...resources].sort((a, b) => Number(a.kind === 'session') - Number(b.kind === 'session'));
      for (const resource of sorted) {
        if (resource.kind === 'session' && blockedSessions.has(resource.sessionId)) {
          cleanup.pending.push(resource);
          continue;
        }
        try {
          await remove(resource);
          cleanup.deleted.push(resource);
        } catch {
          cleanup.pending.push(resource);
          if (resource.kind === 'share' || resource.kind === 'question') blockedSessions.add(resource.sessionId);
        }
      }
    };
    const chat = new NativeResearchChat({
      request,
      stream: (path, options) => rawRequest(this.webUrl, path, options),
      own,
      signal,
    });
    const content = new NativeResearchContent({ request, own, signal, webUrl: this.webUrl });
    const ensureConversation = async () => {
      if (!conversation) conversation = await chat.create('pro');
      return conversation;
    };
    const act = async key => {
      if (key === 'ai_tutor_asking' || key === 'gpt_pro_asking_v2') {
        conversation = await chat.create(key === 'ai_tutor_asking' ? 'reason' : 'pro');
      } else if (key === 'follow_up_guide') {
        await chat.followup(await ensureConversation());
      } else if (key === 'save_to_note') {
        await content.saveNote(await ensureConversation());
      } else if (key === 'open_paper_detail') {
        await content.openPaper(await ensureConversation());
      } else if (key === 'collect_paper') {
        await content.collectPaper(await ensureConversation());
      } else if (key === 'share_conversation') {
        const session = await ensureConversation();
        own({ kind: 'share', sessionId: session.sessionId });
        await request(`${sigma}/api/v3/session/${encodeURIComponent(session.sessionId)}/share`, { method: 'PUT', body: { share: true }, signal });
      }
    };

    for (const resource of pendingCleanup) own(resource);
    await clean(owned.values());
    owned.clear();
    try {
      signal?.throwIfAborted();
      await readList(signal);
      state = catalogState();
      if (state === 'active') {
        for (const key of selectedTaskKeys) {
          if (catalogState() !== 'active') break;
          const task = tasks.find(item => item.key === key);
          if (!task || task.status !== 0) continue;
          signal?.throwIfAborted();
          attempted.add(key);
          try {
            await act(key);
          } catch (error) {
            actionErrors.set(key, errorMessage(error));
            if (error.name === 'SiteVerificationRequired') throw error;
          }
          await readList(signal);
        }
        state = catalogState();
        if (state === 'active' && tasks.some(task => task.state === 'failed')) state = 'failed';
      }
    } catch (error) {
      state = 'failed';
      message = errorMessage(error);
      for (const task of tasks) {
        if (task.state === 'pending' && attempted.has(task.key)) {
          task.state = 'failed';
          task.message = actionErrors.get(task.key) ?? message;
          task.retryable = true;
        }
      }
    } finally {
      await clean(owned.values());
    }
    return {
      state,
      tasks,
      stages: list?.stageStatus ?? [],
      ...(expiresAt === undefined ? {} : { expiresAt }),
      cleanup,
      ...(message ? { message } : {}),
    };
  }
}
