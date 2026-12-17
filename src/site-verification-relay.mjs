import { createServer } from 'node:http';

const verificationCookie = name => /^(?:ssxmod_|acw_|aliyungf_|x5sec)/u.test(name);

export async function startSiteVerificationRelay({ url, method, headers, body, fetch: request = globalThis.fetch, port = 0 }) {
  const target = new URL(url);
  const cookies = new Map();
  let userAgent;
  let verdict;
  let taskResult;
  let resolveResponse;
  let rejectResponse;
  let settled = false;
  const response = new Promise((resolve, reject) => {
    resolveResponse = resolve;
    rejectResponse = reject;
  });

  const readCookies = text => {
    for (const part of (text ?? '').split(';')) {
      const pair = part.trim();
      const at = pair.indexOf('=');
      const name = pair.slice(0, at);
      if (verificationCookie(name)) cookies.set(name, pair.slice(at + 1));
    }
  };
  const upstream = async (input, init = {}) => {
    const requestHeaders = new Headers(init.headers);
    if (userAgent) requestHeaders.set('User-Agent', userAgent);
    if (cookies.size) requestHeaders.set('Cookie', [...cookies].map(([name, value]) => `${name}=${value}`).join('; '));
    const result = await request(input, { ...init, headers: requestHeaders });
    for (const cookie of result.headers.getSetCookie()) readCookies(cookie.split(';', 1)[0]);
    return result;
  };
  const browserHeaders = result => {
    const setCookie = result.headers.getSetCookie().filter(value => verificationCookie(value.slice(0, value.indexOf('=')))).map(value => value.split(';').filter((part, index) => index === 0 || !/^\s*(?:domain=|secure\s*$|samesite=)/iu.test(part)).join(';') + '; SameSite=Lax');
    return { 'Content-Type': result.headers.get('content-type') ?? 'application/octet-stream', 'Cache-Control': 'no-store', ...(setCookie.length ? { 'Set-Cookie': setCookie } : {}) };
  };
  const receipt = () => {
    const completed = taskResult?.tasks.filter(task => task.state === 'completed').length;
    const progress = taskResult ? `<p>新手任务 ${completed}/${taskResult.tasks.length} 已完成</p>` : '';
    const status = verdict?.message ? '<p>原站网络响应待确认</p>' : verdict ? `<p>原站 HTTP ${verdict.status}，${verdict.json ? 'JSON 回执已接收' : 'HTML 回执已接收'}</p>` : '<p>等待浏览器校验</p>';
    return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>站点校验结果</title><main><h1>站点校验结果</h1>${status}${progress}<a href="/">刷新结果</a></main></html>`;
  };
  const server = createServer((req, res) => {
    const handle = async () => {
      const incoming = new URL(req.url, 'http://127.0.0.1');
      readCookies(req.headers.cookie);
      if (incoming.pathname === '/') {
        if (settled) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(receipt());
        } else {
          res.writeHead(303, { Location: `${target.pathname}${target.search}` });
          res.end();
        }
        return;
      }
      if (incoming.pathname === target.pathname) {
        if (settled) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(receipt());
          return;
        }
        userAgent = req.headers['user-agent'];
        const original = new URL(target);
        let hasProof = false;
        for (const [name, value] of incoming.searchParams) {
          if (/^(?:type|encode)__\d+$/u.test(name) || name === 'alichlgref') original.searchParams.set(name, value);
          if (/^(?:type|encode)__\d+$/u.test(name) && value) hasProof = true;
        }
        const result = await upstream(original, { method, headers, body });
        const text = await result.text();
        const isChallenge = text.includes('aliyun_waf_');
        if (isChallenge && !hasProof) {
          res.writeHead(200, browserHeaders(result));
          res.end(text);
          return;
        }
        verdict = { status: result.status, json: result.headers.get('content-type')?.includes('application/json') ?? false, parameterNames: [...original.searchParams.keys()] };
        settled = true;
        resolveResponse(new Response(text, { status: result.status, headers: { 'Content-Type': result.headers.get('content-type') ?? 'text/plain' } }));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(receipt());
        return;
      }
      const chunks = [];
      if (!['GET', 'HEAD'].includes(req.method)) for await (const chunk of req) chunks.push(chunk);
      const result = await upstream(`${target.origin}${incoming.pathname}${incoming.search}`, {
        method: req.method,
        headers: { ...(req.headers['content-type'] ? { 'Content-Type': req.headers['content-type'] } : {}) },
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      });
      res.writeHead(result.status, browserHeaders(result));
      res.end(Buffer.from(await result.arrayBuffer()));
    };
    handle().catch(error => {
      verdict = { status: 502, json: false, message: error.message };
      if (!settled) {
        settled = true;
        rejectResponse(error);
      }
      if (res.headersSent) {
        res.destroy(error);
        return;
      }
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('原站网络响应待确认');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}/`, response, fetch: upstream,
    get verdict() { return verdict; },
    finish(result) { taskResult = result; },
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}
