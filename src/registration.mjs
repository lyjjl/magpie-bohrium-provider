import { ProtocolError } from './auth.mjs';

export const REGISTRATION_URL = 'https://l.dp-lib.com/ieRTpZBU';
const invitePath = '/bohrscience/invite';
const gatewayPath = '/platform-gateway/v1/activity/invite';

export async function resolveRegistrationLink({ url = REGISTRATION_URL, fetch = globalThis.fetch, signal } = {}) {
  const response = await fetch(url, { redirect: 'follow', ...(signal ? { signal } : {}) });
  if (!response.ok) throw new Error(`registration link resolution failed (HTTP ${response.status})`);
  const landingUrl = response.url;
  let landing;
  try {
    landing = new URL(landingUrl);
  } catch {
    throw new Error('registration link resolved to an invalid URL');
  }
  const activityId = landing.searchParams.get('activityId');
  const ref = landing.searchParams.get('ref')?.trim();
  if (landing.protocol !== 'https:' || landing.hostname !== 'www.bohrium.com'
    || landing.pathname !== invitePath || activityId !== '2' || !ref) {
    throw new Error('registration link does not resolve to a valid invitation');
  }
  return { url, landingUrl, activityId, ref };
}

export async function ensureRegistrationInvitation({ client, session, registration, platformGatewayUrl = 'https://platform-gateway.dp.tech' }) {
  const { activityId, ref: targetRef } = registration;
  const apiUrl = (endpoint, params) => {
    const url = new URL(`${gatewayPath}/${endpoint}`, platformGatewayUrl);
    if (params) for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url;
  };
  const request = async (endpoint, params, options) => {
    const url = apiUrl(endpoint, params);
    const result = await client.request(url, { token: session.token, ...options });
    if (result.code !== 0) throw new ProtocolError(url, 200, result);
    return result;
  };
  const result = status => ({ source: { url: registration.url, activityId }, targetRef, status });
  const ownResponse = await request('ref', { activityId });
  const ownRef = [ownResponse.data?.ref, ownResponse.data?.inviteRef, ownResponse.data?.code].find(value => typeof value === 'string' && value.trim())?.trim();
  if (!ownRef) throw new Error('invitation self-ref response omitted ref');
  if (ownRef === targetRef) return result('self');

  const current = await request('detail', { activityId });
  const invitee = current.data?.invitee;
  const actualBoundRef = invitee?.inviterRef?.trim() || undefined;
  const alreadyBound = invitee && invitee.status !== 'not_eligible'
    && (invitee.status === 'bound' || (invitee.boundAt != null && invitee.boundAt > 0) || (invitee.milestones?.length ?? 0) > 0);
  if (alreadyBound) return { ...result('existing-bound'), actualBoundRef, inviteeStatus: invitee.status };
  if (current.data?.queryEligible === false || invitee?.status === 'not_eligible') return { ...result('ineligible'), inviteeStatus: invitee?.status };

  await request('bind', undefined, { body: { ref: targetRef } });
  const confirmed = await request('detail', { activityId });
  const confirmedInvitee = confirmed.data?.invitee;
  const confirmedRef = confirmedInvitee?.inviterRef?.trim();
  const confirmedBound = confirmedInvitee && confirmedInvitee.status !== 'not_eligible'
    && (confirmedInvitee.status === 'bound' || (confirmedInvitee.boundAt != null && confirmedInvitee.boundAt > 0) || (confirmedInvitee.milestones?.length ?? 0) > 0);
  if (!confirmedBound || confirmedRef !== targetRef) throw new Error('invitation bind confirmation did not match requested ref');
  return { ...result('bound'), actualBoundRef: confirmedRef, inviteeStatus: confirmedInvitee.status };
}
