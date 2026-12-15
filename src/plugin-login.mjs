import { BohriumClient } from './auth.mjs';
import { startCaptchaServer } from './captcha-server.mjs';
import { BohriumGateway, PORTAL_URL } from './gateway.mjs';
import { resolveRegistrationLink, ensureRegistrationInvitation } from './registration.mjs';

function tokenClaims(token) {
  try {
    const payload = token.split('.')[1];
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}

function oauthSuccess(session, phone, key, registration) {
  const claims = tokenClaims(session.token);
  const uid = session.user?.userId ?? session.user?.uid ?? session.user?.id ??
    claims.identity?.userId ?? claims.userId ?? claims.sub;
  if (uid == null || String(uid) === '') throw new Error('玻尔账号资料未提供用户 ID');
  const expiry = Number(claims.exp);
  return {
    type: 'success',
    access: session.token,
    refresh: session.token,
    expires: Number.isFinite(expiry) && expiry > 0 ? expiry * 1000 : 0,
    accountId: phone,
    uid: String(uid),
    gatewayKey: key.key,
    gatewayKeyId: key.id,
    autoTasks: true,
    ...(registration ? { registration } : {}),
  };
}

/** Start isolated browser-based phone login and return its local URL and OAuth callback. */
export async function beginAccountLogin({
  phone,
  register = false,
  registrationUrl,
  signal,
  platformUrl,
  apiBaseUrl,
  portalUrl,
  platformGatewayUrl,
  fetch = globalThis.fetch,
} = {}) {
  if (signal?.aborted) throw signal.reason ?? new Error('Login cancelled');
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort(signal.reason ?? new Error('Login cancelled'));
  signal?.addEventListener('abort', abortFromCaller, { once: true });
  const client = new BohriumClient({ platformUrl, apiBaseUrl, fetch, signal: controller.signal });
  let gateway;
  let accountPhone = phone;
  const gatewayFor = session => gateway ??= new BohriumGateway({
    token: session.token,
    portalUrl,
    fetch,
  });

  let server;
  let invitation;
  let invitationResult;
  try {
    const registration = register
      ? await resolveRegistrationLink({ url: registrationUrl, fetch, signal: controller.signal })
      : undefined;
    server = await startCaptchaServer({
      client,
      phone,
      registrationUrl: registration?.url,
      requireSetup: true,
      signal: controller.signal,
      completeLogin: async (code, context) => {
        accountPhone = context.phone;
        return client.loginWithCode(context.phone, code);
      },
      getAgreements: async session => {
        if (registration) {
          invitation ??= ensureRegistrationInvitation({
            client, session, registration, platformGatewayUrl,
          }).then(result => {
            invitationResult = result;
          }).catch(error => {
            invitation = undefined;
            throw error;
          });
          await invitation;
        }
        const portalBase = portalUrl ?? PORTAL_URL;
        const current = (await gatewayFor(session).config({ signal: controller.signal })).payg_agreements;
        return current.map(agreement => ({
          ...agreement,
          url: new URL(agreement.url, portalBase).href,
        }));
      },
      completeSetup: async (session, agreements) => {
        const key = await gatewayFor(session).ensureKey({
          agreements: agreements.map(({ key, version }) => ({ key, version })),
          paymentMethod: 'photon_only',
          signal: controller.signal,
        });
        return { session, key };
      },
      formatError: (error, route) => route === '/verify'
        ? error.message
        : route === '/login'
          ? register ? '注册并登录尚待完成，请重试' : '短信登录未完成，请检查验证码后重试'
          : '网关密钥设置未完成，请重试',
    });
  } catch (error) {
    signal?.removeEventListener('abort', abortFromCaller);
    throw error;
  }

  let callbackPromise;
  return {
    url: server.url,
    callback(_code, { signal: callbackSignal } = {}) {
      if (callbackPromise) return callbackPromise;
      const abortCallback = () => controller.abort(callbackSignal.reason ?? new Error('Login cancelled'));
      if (callbackSignal?.aborted) abortCallback();
      else callbackSignal?.addEventListener('abort', abortCallback, { once: true });
      callbackPromise = server.authenticated.then(({ session, key }) => {
        return oauthSuccess(session, accountPhone ?? session.user?.phone, key, invitationResult);
      }).finally(async () => {
        callbackSignal?.removeEventListener('abort', abortCallback);
        signal?.removeEventListener('abort', abortFromCaller);
        await server.close();
      });
      return callbackPromise;
    },
  };
}
