const sigma = '/bohrapi/v1/sigma-search';

function paperReferences(value, papers = new Map(), visited = new Set()) {
  if (!value || typeof value !== 'object' || visited.has(value)) return [...papers.values()];
  visited.add(value);
  if (value.paperId != null && value.publicationId != null) papers.set(`${value.paperId}:${value.publicationId}`, value);
  for (const item of Array.isArray(value) ? value : Object.values(value)) paperReferences(item, papers, visited);
  return [...papers.values()];
}

function outgoingMessage(text, state, sessionId = '') {
  return {
    sessionId,
    channel: {
      schema: 'fe', version: 'v1', agent: '', branchId: '', sourceSessionId: '', sourceQuestionId: '', questionId: '',
      answerId: crypto.randomUUID(), messageId: crypto.randomUUID(), role: 'user', auth: 1,
      uiInfo: {
        localMessageId: crypto.randomUUID(), layout: 'main', type: 'ui', subType: '@bohrium-chat/common/markdown',
        content: { text }, response: {}, actionList: [{ key: 'text', action: 'append' }],
      },
      entities: [], state: {}, meta: {},
    },
    system: { payload: state },
  };
}

async function consumeAnswer(response, session, signal) {
  if (!response.ok || !response.headers.get('content-type')?.toLowerCase().includes('text/event-stream') || !response.body) {
    throw new Error(`研究对话流 HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let identity;
  const processEvent = block => {
    let event = 'message';
    const lines = [];
    for (const line of block.split(/\r?\n/u)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) lines.push(line.slice(5).replace(/^ /u, ''));
    }
    if (event === 'heartbeat' || !lines.length) return false;
    if (event === 'stream_error' || event === 'error') throw new Error('研究对话流返回 stream_error');
    const data = JSON.parse(lines.join('\n'));
    if (data.sessionId && data.sessionId !== session.sessionId) return false;
    if (event === 'ready') {
      identity = data.channel ?? data;
      if (identity.questionId) session.questionId = String(identity.questionId);
      return false;
    }
    const channel = data.channel;
    if (!channel || !data.system?.event?.type) return false;
    if ((identity?.questionId && channel.questionId && identity.questionId !== channel.questionId)
      || (identity?.answerId && channel.answerId && identity.answerId !== channel.answerId)
      || (session.questionId && channel.questionId && session.questionId !== channel.questionId)) return false;
    if (channel.questionId) session.questionId = channel.questionId;
    session.papers = [...new Map([...(session.papers ?? []), ...paperReferences(channel)].map(paper => [`${paper.paperId}:${paper.publicationId}`, paper])).values()];
    const type = data.system.event.type;
    const finishState = data.system.status?.finish_state;
    if (type === 'error' || (type === 'finish' && ['failed', 'cancelled'].includes(finishState))) {
      throw new Error(`研究对话状态 ${finishState ?? type}`);
    }
    const fragment = channel.uiInfo?.content?.text;
    if (typeof fragment === 'string' && channel.role !== 'user') {
      const replaces = channel.uiInfo.actionList?.some(action => action.key === 'text' && action.action === 'replace');
      text = replaces ? fragment : text + fragment;
    }
    if (type !== 'finish') return false;
    session.answer = text;
    session.finished = true;
    return true;
  };
  try {
    while (true) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let match;
      while ((match = /\r?\n\r?\n/u.exec(buffer))) {
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (processEvent(block)) return;
      }
      if (done) {
        if (buffer && processEvent(buffer)) return;
        throw new Error('研究对话流结束，等待 finish 状态');
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class NativeResearchChat {
  constructor({ request, stream, own, signal }) {
    this.request = request;
    this.stream = stream;
    this.own = own;
    this.signal = signal;
  }

  async initialize() {
    if (this.gray) return;
    const version = await this.request(`${sigma}/api/v1/snp/version`, { signal: this.signal });
    this.version = version?.version || '';
    this.gray = await this.request(`${sigma}/api/gray/check`, {
      body: { scenes: ['paper', 'adk_science_navigator'], snp_version: this.version }, signal: this.signal,
    });
  }

  async create(model = 'auto') {
    await this.initialize();
    const tutor = model === 'reason';
    const adk = tutor && this.gray.adk_science_navigator?.inGray === true;
    const agentId = adk ? 'science_navigator' : 'sn';
    const scene = adk ? 'adk_science_navigator' : 'paper';
    const state = {
      model, agentId, sessionId: '', scene, streaming: true,
      biz: { sn: { model, modelOptionKey: `${tutor ? 'science_navigator' : 'sn'}:${model}`, discipline: 'All', journal_type: 'foreign' }, uploadList: [] },
    };
    const text = '请用两句话解释 Materials Project 怎样利用第一性原理计算帮助筛选稳定材料，并给出一篇相关研究论文。';
    const body = { query: text, model, discipline: 'All', scene };
    const snp = this.gray[scene]?.inGray === true;
    if (snp) body.SNPReq = outgoingMessage(text, state);
    body.resource_id_list = [];
    body.journal_type = 'foreign';
    body.snp_version = this.version;
    const created = await this.request(`${sigma}/api/v4/ai_search/sessions`, { body, signal: this.signal });
    if (!created?.sessionId) throw new Error('研究会话响应等待 sessionId');
    state.sessionId = created.sessionId;
    const session = { sessionId: created.sessionId, state, finished: false, answer: '' };
    this.own({ kind: 'session', sessionId: session.sessionId });
    if (snp) {
      await this.receive(session);
    } else {
      const history = await this.request(`${sigma}/api/v4/${encodeURIComponent(session.sessionId)}/history`, { signal: this.signal });
      session.historyData = history?.historyData;
      session.papers = paperReferences(history?.historyData);
      if (history?.need_stream === true) await this.receive(session);
      else if (history?.need_stream === false) session.finished = true;
      else throw new Error('原生会话历史未确认 need_stream 状态');
    }
    return session;
  }

  async followup(session) {
    const text = '沿用上文，形成能与凸包距离在筛选稳定材料时分别提供什么信息？请简要比较。';
    const accepted = await this.request(`${sigma}/api/v3/session/chat_agent`, {
      body: { SNPReq: outgoingMessage(text, session.state, session.sessionId), snp_version: this.version }, signal: this.signal,
    });
    if (!accepted?.questionID) throw new Error('研究追问响应等待 questionID');
    session.questionId = String(accepted.questionID);
    session.finished = false;
    await this.receive(session);
  }

  async receive(session) {
    try {
      const streamSignal = this.signal
        ? AbortSignal.any([this.signal, AbortSignal.timeout(30000)])
        : AbortSignal.timeout(30000);
      const response = await this.stream(`${sigma}/api/v3/sse/ai_search/v1/${encodeURIComponent(session.sessionId)}/stream`, {
        signal: streamSignal, headers: { Accept: 'text/event-stream' },
      });
      await consumeAnswer(response, session, streamSignal);
    } catch (error) {
      if (session.questionId && !session.finished) this.own({ kind: 'question', questionId: session.questionId, sessionId: session.sessionId });
      throw error;
    }
  }
}
