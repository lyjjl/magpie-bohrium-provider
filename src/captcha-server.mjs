import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { login } from './auth.mjs';

const page = await readFile(new URL('../web/captcha.html', import.meta.url));
const script = await readFile(new URL('../web/captcha-page.mjs', import.meta.url));

export async function startCaptchaServer({
  client,
  phone,
  completeLogin = code => login(phone, code),
  requireSetup = false,
  registrationUrl,
  getAgreements = async () => [],
  completeSetup = session => session,
  signal,
  formatError = error => error.message,
} = {}) {
  if (signal?.aborted) throw signal.reason ?? new Error('Login cancelled');

  let url;
  let sending;
  let signingIn;
  let settingUp;
  let codeSent = false;
  let loginSession;
  let session;
  let resolveSent;
  let resolveAuthenticated;
  let rejectAuthenticated;
  let authenticationSettled = false;
  const sent = new Promise(resolve => { resolveSent = resolve; });
  const authenticated = new Promise((resolve, reject) => {
    resolveAuthenticated = resolve;
    rejectAuthenticated = reject;
  });
  authenticated.catch(() => {});

  function settleAuthentication(error, value) {
    if (authenticationSettled) return;
    authenticationSettled = true;
    if (error) rejectAuthenticated(error);
    else resolveAuthenticated(value);
  }

  function json(res, status, value) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  }

  function exposedAgreements(items) {
    if (!Array.isArray(items)) throw new Error('门户协议配置格式无效');
    return items.map(item => {
      const { key, title, url: href, version } = item ?? {};
      let parsed;
      try { parsed = new URL(href); } catch { throw new Error('门户协议链接无效'); }
      if (typeof key !== 'string' || !key || typeof title !== 'string' || !title ||
          typeof version !== 'string' || !version || parsed.protocol !== 'https:') {
        throw new Error('门户协议配置格式无效');
      }
      return { key, title, version, url: parsed.href };
    });
  }

  function sameAgreementVersions(accepted, current) {
    if (!Array.isArray(accepted) || accepted.length !== current.length) return false;
    const received = new Map();
    for (const agreement of accepted) {
      if (!agreement || typeof agreement.key !== 'string' || typeof agreement.version !== 'string' || received.has(agreement.key)) return false;
      received.set(agreement.key, agreement.version);
    }
    return current.every(({ key, version }) => received.get(key) === version);
  }

  async function readBody(req) {
    let text = '';
    for await (const chunk of req) text += chunk;
    try {
      const data = JSON.parse(text);
      return data && typeof data === 'object' && !Array.isArray(data) ? data : undefined;
    } catch {
      return undefined;
    }
  }

  async function handle(req, res) {
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(page);
      return;
    }
    if (req.method === 'GET' && req.url === '/captcha-page.mjs') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(script);
      return;
    }
    if (req.method === 'GET' && req.url === '/config') {
      json(res, 200, {
        ...await client.getCaptchaConfig(),
        phone,
        ...(registrationUrl === undefined ? {} : { registrationUrl }),
      });
      return;
    }
    if (req.method === 'GET' && req.url === '/status') {
      json(res, 200, requireSetup
        ? { codeSent, authenticated: !!session, loginAuthenticated: !!loginSession, setupComplete: !!session, setupRequired: true }
        : { codeSent, authenticated: !!session });
      return;
    }
    if (req.method === 'GET' && req.url === '/agreements' && requireSetup && loginSession) {
      json(res, 200, { agreements: exposedAgreements(await getAgreements(loginSession)) });
      return;
    }
    if (req.method !== 'POST' || !['/phone', '/verify', '/login', '/setup'].includes(req.url)) {
      json(res, 404, { message: '请选择登录页面入口' });
      return;
    }
    if (req.headers.origin !== url) {
      json(res, 403, { message: '请从本地登录页面提交' });
      return;
    }
    const data = await readBody(req);
    if (!data) {
      json(res, 400, { message: '请重新提交表单' });
      return;
    }
    if (req.url === '/phone') {
      if (phone !== undefined || typeof data.phone !== 'string' || !/^\+?\d{7,15}$/.test(data.phone)) {
        json(res, 400, { message: '请输入有效手机号' });
        return;
      }
      phone = data.phone;
      json(res, 200, { phone });
      return;
    }
    if (req.url === '/verify') {
      if (!phone || data.ret !== 0 || data.errorCode || typeof data.ticket !== 'string' || !data.ticket || typeof data.randstr !== 'string' || !data.randstr) {
        json(res, 400, { message: '请先完成官方验证' });
        return;
      }
      sending ??= client.sendCode(phone, { ticket: data.ticket, randStr: data.randstr })
        .catch(error => { sending = undefined; throw error; });
      await sending;
      codeSent = true;
      json(res, 200, { accepted: true });
      resolveSent();
      return;
    }
    if (req.url === '/login') {
      if (!phone || typeof data.code !== 'string' || !/^\d{6}$/.test(data.code)) {
        json(res, 400, { message: '请输入六位短信验证码' });
        return;
      }
      if (!loginSession) {
        signingIn ??= completeLogin(data.code, { phone, signal })
          .catch(error => { signingIn = undefined; throw error; });
        loginSession = await signingIn;
      }
      if (requireSetup) {
        json(res, 200, { authenticated: true, agreements: exposedAgreements(await getAgreements(loginSession)) });
        return;
      }
      session = loginSession;
      json(res, 200, { authenticated: true, user: session.user });
      settleAuthentication(null, session);
      return;
    }
    if (!requireSetup || !loginSession) {
      json(res, 409, { message: '请先完成短信登录' });
      return;
    }
    const agreements = exposedAgreements(await getAgreements(loginSession));
    if (!sameAgreementVersions(data.agreements, agreements)) {
      json(res, 409, { message: '协议版本已更新，请重新阅读并同意', agreements });
      return;
    }
    if (session) {
      json(res, 200, { configured: true });
      return;
    }
    settingUp ??= completeSetup(loginSession, agreements)
      .then(result => { session = result; return result; })
      .catch(error => { settingUp = undefined; throw error; });
    const completed = await settingUp;
    json(res, 200, { configured: true });
    settleAuthentication(null, completed);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(error => {
      if (!res.headersSent) {
        const status = error.status === 409 ? 409 : 502;
        const message = formatError(error, req.url);
        json(res, status, status === 409 && Array.isArray(error.agreements)
          ? { message, agreements: exposedAgreements(error.agreements) }
          : { message });
      } else {
        res.destroy(error);
      }
    });
  });
  let closePromise;
  const close = () => {
    if (closePromise) return closePromise;
    signal?.removeEventListener('abort', onAbort);
    closePromise = new Promise((resolve, reject) => {
      if (!server.listening) { resolve(); return; }
      server.close(error => error ? reject(error) : resolve());
    });
    return closePromise;
  };
  const onAbort = () => {
    const error = signal.reason ?? new Error('Login cancelled');
    settleAuthentication(error);
    void close();
  };
  server.on('error', error => {
    settleAuthentication(error);
    void close();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  url = `http://127.0.0.1:${server.address().port}`;
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) {
    onAbort();
    await close();
    throw signal.reason ?? new Error('Login cancelled');
  }
  return { url, sent, authenticated, close };
}
