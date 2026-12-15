import { readFile, writeFile } from 'node:fs/promises';

export const sessionFile = new URL('../.bohrium-session.json', import.meta.url);
export const CAPTCHA_APP_ID = 194611140;
const userAgent = 'scix-mjs/1.0';
const device = Buffer.from(JSON.stringify({
  userAgent,
  screenInfo: { with: 0, height: 0 },
  memory: 0,
})).toString('base64');
const refer = {
  utmSource: '', utmMedium: '', utmCampaign: '', msclkid: '', utmTerm: '',
  utmPageId: '', utmPage: '', webSearchEngine: 'direct', bdVid: '',
  qhClickId: '', gaClientId: '', gaSessionId: '',
};

export class ProtocolError extends Error {
  constructor(url, status, response) {
    const message = response.error?.msg ?? response.message ?? response.msg ?? `HTTP ${status}`;
    super(`${new URL(url).pathname}: ${message} (HTTP ${status}, code=${response.code ?? '-'})`);
    this.status = status;
    this.code = response.code;
  }
}

export class BohriumClient {
  constructor({
    platformUrl = 'https://platform.bohrium.com',
    apiBaseUrl = 'https://agent.bohrium.com',
    token,
    fetch,
    signal,
  } = {}) {
    this.platformUrl = platformUrl;
    this.apiBaseUrl = apiBaseUrl;
    this.token = token;
    this.fetch = fetch;
    this.signal = signal;
  }

  async request(url, { body, token } = {}) {
    const response = await (this.fetch ?? globalThis.fetch)(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Language': 'zh-cn',
        'User-Agent': userAgent,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: this.signal
        ? AbortSignal.any([this.signal, AbortSignal.timeout(20_000)])
        : AbortSignal.timeout(20_000),
    });
    const result = await response.json();
    if (!response.ok) throw new ProtocolError(url, response.status, result);
    return result;
  }

  async getCaptchaConfig() {
    const url = new URL('/api/captcha/encrypt_appid', this.platformUrl);
    const result = await this.request(url, { body: { captchaAppId: CAPTCHA_APP_ID } });
    if (result.code !== 0) throw new ProtocolError(url, 200, result);
    if (typeof result.data?.signAppIdStr !== 'string' || !result.data.signAppIdStr) {
      throw new Error('验证码配置响应未提供 signAppIdStr');
    }
    return { captchaAppId: CAPTCHA_APP_ID, signAppIdStr: result.data.signAppIdStr };
  }

  async sendCode(phone, { ticket, randStr, captchaAppId = CAPTCHA_APP_ID } = {}) {
    const url = new URL('/api/account/code/send_by_phone_v3', this.platformUrl);
    const result = await this.request(url, { body: {
      phone: phone.startsWith('+') ? phone : `+86${phone}`,
      channel: 'scix-desktop',
      sceneType: 2,
      tokenKey: '',
      Version: 'v2',
      captchaSceneId: '1cg9xwt4',
      businessLine: 'bohrium',
      ticket,
      randStr,
      captchaAppId,
    } });
    if (result.code !== 0) throw new ProtocolError(url, 200, result);
    return result.data;
  }

  async loginWithCode(phone, phoneCode) {
    const url = new URL('/api/account/v2/login/phone_code', this.platformUrl);
    const result = await this.request(url, { body: {
      phone: phone.startsWith('+') ? phone : `+86${phone}`,
      phoneCode,
      businessLine: 'bohrium',
      refer,
      autoRegist: true,
      channel: 'scix-desktop',
      sceneType: 2,
      isOversea: false,
      bizCode: '',
      device,
    } });
    if (result.code !== 0) throw new ProtocolError(url, 200, result);
    const token = result.data?.token;
    if (typeof token !== 'string' || token.length === 0) {
      throw new Error('登录响应未提供 data.token');
    }
    const user = await this.getCurrentUser(token);
    this.token = token;
    return { token, user, authenticatedAt: new Date().toISOString() };
  }

  async getCurrentUser(token = this.token) {
    if (!token) throw new Error('请先登录');
    return this.request(new URL('/api/v1/auth/me', this.apiBaseUrl), { token });
  }
}

export async function login(phone, code, { file = sessionFile, ...options } = {}) {
  const client = new BohriumClient(options);
  const session = await client.loginWithCode(phone, code);
  await writeFile(file, `${JSON.stringify(session, null, 2)}\n`);
  return session;
}

export async function loadClient({ file = sessionFile, ...options } = {}) {
  const session = JSON.parse(await readFile(file, 'utf8'));
  return new BohriumClient({ ...options, token: session.token });
}
