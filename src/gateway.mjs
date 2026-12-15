
export const GATEWAY_URL = 'https://open.bohrium.com/openapi/model-gateway/v1';
export const PORTAL_URL = 'https://coding-plan.dp.tech';

const ACCOUNT_PATH = '/portal-api';
const MODEL_PATHS = new Set(['/responses', '/chat/completions', '/messages']);
const HOSTED_TOOLS = new Set([
  'code_interpreter', 'file_search', 'web_search_preview', 'web_search', 'mcp', 'image_generation',
]);

export class BohriumGateway {
  constructor({ token, key, portalUrl = PORTAL_URL, baseUrl = GATEWAY_URL, fetch = globalThis.fetch } = {}) {
    this.token = token;
    this.key = key;
    this.portalUrl = portalUrl.replace(/\/$/, '');
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.fetchImpl = fetch;
  }

  async config({ signal } = {}) {
    return this.#json(`${this.portalUrl}/portal-config`, { signal });
  }

  async overview({ signal } = {}) {
    return this.#portalJson('/overview', { signal });
  }

  async models({ signal } = {}) {
    const result = this.key
      ? await this.#json(`${this.baseUrl}/models`, { signal, headers: this.#keyHeaders() })
      : await this.#portalJson('/models', { signal });
    return Array.isArray(result) ? result : result?.data ?? [];
  }

  async keys({ signal } = {}) {
    const result = await this.#portalJson('/api-keys', { signal });
    return Array.isArray(result) ? result : result?.data ?? [];
  }

  async ensureKey({ agreements = [], paymentMethod = 'photon_only', signal } = {}) {
    const [config, keys] = await Promise.all([this.config({ signal }), this.keys({ signal })]);
    const owned = keys.find(item => item?.name === 'Magpie' && item.payment_method === paymentMethod && typeof item.id === 'string');
    if (owned) {
      const revealed = await this.#portalJson(`/api-keys/${encodeURIComponent(owned.id)}/reveal`, {
        method: 'POST', body: {}, signal,
      });
      return { key: revealed.key, id: owned.id, name: owned.name };
    }
    const mismatched = keys.find(item => item?.name === 'Magpie' && item.payment_method !== paymentMethod);
    if (mismatched) throw new Error(`The existing Magpie key uses ${mismatched.payment_method ?? 'an unknown payment method'}; choose that method to reuse it.`);

    const current = config?.payg_agreements;
    if (!Array.isArray(current) || !sameAgreements(current, agreements)) {
      throw new Error('Creating a Magpie key requires consent to the current payg agreements.');
    }
    const result = await this.#portalJson('/api-keys', {
      method: 'POST',
      body: { name: 'Magpie', payment_method: paymentMethod, agreements: current.map(({ key, version }) => ({ key, version })) },
      signal,
    });
    return { key: result.key, id: result.id, name: result.name ?? 'Magpie' };
  }

  async fetch(input, init = {}) {
    const url = new URL(input instanceof Request ? input.url : input, this.baseUrl);
    const base = new URL(this.baseUrl);
    if (url.origin !== base.origin || !url.pathname.startsWith(`${base.pathname}/`) || !MODEL_PATHS.has(url.pathname.slice(base.pathname.length))) {
      return openAIError(404, 'not_found', 'Only model inference endpoints are available through the Bohrium gateway.');
    }
    if (url.pathname.endsWith('/responses')) {
      const body = init.body ?? (input instanceof Request ? await input.clone().text() : undefined);
      const blocked = blockedHostedTool(body);
      if (blocked) return openAIError(400, 'unsupported_tool_type', `Hosted tool type "${blocked.tool.type}" executes outside the caller. Use a client-executed function/custom tool or local shell instead.`, `tools[${blocked.index}].type`);
    }
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init.headers).forEach((value, name) => headers.set(name, value));
    headers.set('authorization', `Bearer ${this.key}`);
    headers.delete('x-bohrium-token');
    return this.fetchImpl(input instanceof Request ? input : url, { ...init, headers });
  }

  #keyHeaders() {
    return this.key ? { authorization: `Bearer ${this.key}` } : {};
  }

  #portalJson(path, { method = 'GET', body, signal } = {}) {
    if (!this.token) throw new Error('Bohrium account authentication is required for portal management.');
    return this.#json(`${this.portalUrl}${ACCOUNT_PATH}${path}`, {
      method, body, signal, headers: { 'x-bohrium-token': this.token },
    });
  }

  async #json(url, { method = 'GET', body, signal, headers = {} } = {}) {
    const response = await this.fetchImpl(url, {
      method,
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    });
    let data;
    try { data = await response.json(); } catch { data = undefined; }
    if (!response.ok) throw apiError(response.status, data);
    return data;
  }
}

export function toMagpieModels(rawModels, { baseUrl = GATEWAY_URL } = {}) {
  const url = baseUrl.replace(/\/$/, '');
  const models = {};
  for (const raw of rawModels ?? []) {
    if (!raw || typeof raw.id !== 'string' || !raw.id || raw.lifecycle === 'deprecated') continue;
    const protocols = raw.protocols;
    if (!Array.isArray(protocols)) continue;
    const api = protocols.includes('responses')
      ? '@ai-sdk/openai'
      : protocols.includes('messages')
        ? '@ai-sdk/anthropic'
        : protocols.includes('chat')
          ? '@ai-sdk/openai-compatible'
          : undefined;
    if (!api) continue;

    const entry = { id: raw.id, name: raw.display_name ?? raw.name ?? raw.id, api: { id: raw.id, url, npm: api } };
    const gateway = raw.gateway;
    const limits = gateway?.limits;
    const context = limits?.context_window_tokens ?? raw.context_length ?? raw.max_input_tokens;
    const output = limits?.max_output_tokens ?? raw.max_tokens;
    if (Number.isFinite(context) || Number.isFinite(output)) {
      entry.limit = {};
      if (Number.isFinite(context)) entry.limit.context = context;
      if (Number.isFinite(output)) entry.limit.output = output;
    }
    const inputs = gateway?.modalities?.input;
    const capabilities = {
      ...(typeof gateway?.reasoning?.supported === 'boolean' ? { reasoning: gateway.reasoning.supported } : {}),
      ...(typeof gateway?.capabilities?.tool_call === 'boolean' ? { toolcall: gateway.capabilities.tool_call } : {}),
      ...(Array.isArray(inputs) ? { attachment: inputs.some(value => value !== 'text'), input: Object.fromEntries(inputs.map(value => [value, true])) } : {}),
    };
    if (Object.keys(capabilities).length) entry.capabilities = capabilities;
    const levels = gateway?.reasoning?.effort?.levels;
    if (gateway?.reasoning?.supported && Array.isArray(levels)) entry.variants = Object.fromEntries(levels.map(level => [level, {}]));
    models[raw.id] = entry;
  }
  return models;
}

function sameAgreements(current, accepted) {
  if (!Array.isArray(accepted) || accepted.length !== current.length) return false;
  const acceptedVersions = new Map(accepted.map(item => [item.key, item.version]));
  return acceptedVersions.size === accepted.length && current.every(item => acceptedVersions.get(item.key) === item.version);
}

function blockedHostedTool(body) {
  if (typeof body !== 'string' && !(body instanceof Uint8Array)) return undefined;
  let request;
  try { request = JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body)); } catch { return undefined; }
  if (!Array.isArray(request.tools)) return undefined;
  return request.tools.map((tool, index) => ({ tool, index })).find(({ tool }) => HOSTED_TOOLS.has(tool?.type) || (tool?.type === 'shell' && tool.environment?.type !== 'local'));
}

function apiError(status, response) {
  const detail = response?.error ?? response;
  const error = new Error(detail?.message ?? `Bohrium returned HTTP ${status}.`);
  error.status = status;
  error.code = detail?.code;
  error.response = response;
  if (status === 401) error.signIn = 'expired';
  return error;
}

function openAIError(status, code, message, param) {
  const error = { message, type: 'invalid_request_error', code, ...(param ? { param } : {}) };
  return new Response(JSON.stringify({ error }), { status, headers: { 'content-type': 'application/json' } });
}
