const library = '/bohrapi/v1/literature-sage';
const sourceTitle = 'Materials Project research';

function historyText(historyData) {
  let text = '';
  const visit = value => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value.text === 'string' && value.role !== 'user') text += value.text;
    for (const [key, item] of Object.entries(value)) {
      if (key !== 'text') visit(item);
    }
  };
  visit(historyData);
  return text;
}

export class NativeResearchContent {
  constructor({ request, own, signal, webUrl }) {
    this.request = request;
    this.own = own;
    this.signal = signal;
    this.webUrl = webUrl;
  }

  async saveNote(session) {
    const answer = session.answer || historyText(session.historyData);
    if (!answer.trim()) throw new Error('研究回答尚未提供可保存的正文');
    const notebooks = await this.request(`${library}/api/v1/notebook/list`, {
      body: { sortBy: 'updateTime', order: 'desc' }, signal: this.signal,
    });
    const notebook = notebooks?.list?.find(item => item.notebookType === 1);
    if (!notebook?.notebookNodeId) throw new Error('笔记本列表未返回默认笔记本');
    const created = await this.request(`${library}/api/v1/notebook/note/create`, {
      body: {
        notebookNodeId: notebook.notebookNodeId,
        content: answer,
        title: sourceTitle,
        source: { title: sourceTitle, url: new URL(`/chat/${encodeURIComponent(session.sessionId)}`, this.webUrl).href },
      },
      signal: this.signal,
    });
    if (!created?.noteNodeId) throw new Error('笔记创建响应未返回 noteNodeId');
    this.own({ kind: 'note', noteNodeId: created.noteNodeId, notebookNodeId: notebook.notebookNodeId });
  }

  async paperFrom(session) {
    const paper = session.papers?.[0];
    if (!paper) throw new Error('研究回答未包含可核对的真实 paperId/publicationId 引用');
    const details = await this.request(`${library}/api/v1/paper/detail`, {
      body: { paperList: [{ paperId: paper.paperId, publicationId: paper.publicationId }] }, signal: this.signal,
    });
    if (!details) throw new Error('文献详情响应未返回内容');
    return { ...paper, detail: details };
  }

  async openPaper(session) {
    await this.paperFrom(session);
  }

  async collectPaper(session) {
    const paper = await this.paperFrom(session);
    const paperType = paper.paperType === 1 ? 1 : 0;
    const favorite = await this.request(`${library}/api/v1/favorite/paper/folders`, {
      body: { paperId: paper.paperId, publicationId: paper.publicationId, paperType }, signal: this.signal,
    });
    const parentIds = Array.isArray(favorite?.parentIds) ? favorite.parentIds : [];
    const directories = await this.request(`${library}/api/v1/folder/directory?folderId=0`, { signal: this.signal });
    const root = directories?.result?.find(folder => folder.parentId === 0 && folder.privilege === 1 && !parentIds.includes(folder.folderId));
    if (!root) throw new Error('当前账户没有可用于临时文献收藏的自有目录');
    const resource = { kind: 'favorite', paperId: paper.paperId, publicationId: paper.publicationId, paperType, addedParentIds: [root.folderId] };
    this.own(resource);
    const result = await this.request(`${library}/api/v1/favorite/paper/set`, {
      body: { paperId: paper.paperId, publicationId: paper.publicationId, paperType, parentIds: [...parentIds, root.folderId] },
      signal: this.signal,
    });
    resource.addedParentIds = result?.addedParentIds ?? [];
    if (!resource.addedParentIds.length) throw new Error('收藏响应未确认新增的自有目录');
  }
}
