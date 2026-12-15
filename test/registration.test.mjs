import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveRegistrationLink, ensureRegistrationInvitation, REGISTRATION_URL } from '../src/registration.mjs';

const json = data => ({ code: 0, data });
function clientFor(responses) {
  const calls = [];
  return {
    calls,
    async request(url, options) {
      calls.push({ url: new URL(url), options });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  };
}
const session = { token: 'fixture-secret', user: { userId: 'fixture-user' } };
const registration = { url: 'https://short.invalid/register', landingUrl: 'https://www.bohrium.com/bohrscience/invite?activityId=2&ref=target-ref', activityId: '2', ref: 'target-ref' };
const detail = invitee => json({ invitee, queryEligible: true });

test('resolves the configured short link and validates its activity referral', async () => {
  assert.equal(REGISTRATION_URL, 'https://l.dp-lib.com/ieRTpZBU');
  const resolved = await resolveRegistrationLink({
    url: 'https://short.invalid/x',
    fetch: async () => ({ ok: true, url: registration.landingUrl }),
  });
  assert.deepEqual(resolved, { ...registration, url: 'https://short.invalid/x' });
  await assert.rejects(resolveRegistrationLink({ url: 'https://short.invalid/x', fetch: async () => ({ ok: true, url: 'https://www.bohrium.com/bohrscience/invite?activityId=3&ref=nope' }) }), /registration link/i);
});

test('does not bind a self referral', async () => {
  const client = clientFor([json({ ref: 'target-ref' })]);
  const result = await ensureRegistrationInvitation({ client, session, registration });
  assert.equal(result.status, 'self');
  assert.equal(result.targetRef, 'target-ref');
  assert.equal(client.calls.length, 1);
});

test('preserves an existing inviter relation', async () => {
  const client = clientFor([json({ code: 'own-ref' }), detail({ status: 'bound', inviterRef: 'prior-ref', boundAt: 1 })]);
  const result = await ensureRegistrationInvitation({ client, session, registration });
  assert.equal(result.status, 'existing-bound');
  assert.equal(result.actualBoundRef, 'prior-ref');
  assert.equal(client.calls.length, 2);
});

test('does not bind an account explicitly ineligible for queries', async () => {
  const client = clientFor([json({ code: 'own-ref' }), json({ queryEligible: false, invitee: { status: 'not_eligible' } })]);
  const result = await ensureRegistrationInvitation({ client, session, registration });
  assert.equal(result.status, 'ineligible');
  assert.equal(client.calls.length, 2);
});

test('binds a fresh eligible account then confirms the resulting relation', async () => {
  const client = clientFor([
    json({ inviteRef: 'own-ref' }), detail({ status: 'eligible' }), json({ accepted: true }),
    detail({ status: 'bound', inviterRef: 'target-ref', boundAt: 10 }),
  ]);
  const result = await ensureRegistrationInvitation({ client, session, registration });
  assert.equal(result.status, 'bound');
  assert.equal(result.actualBoundRef, 'target-ref');
  assert.equal(client.calls[2].options.body.ref, 'target-ref');
  assert.deepEqual(client.calls[2].options, { token: session.token, body: { ref: 'target-ref' } });
});

test('surfaces business rejections before reading further or creating a relation', async () => {
  const expired = clientFor([{ code: 2100, message: 'expired', data: { ref: 'own-ref' } }]);
  await assert.rejects(ensureRegistrationInvitation({ client: expired, session, registration }), error => error.code === 2100);
  assert.equal(expired.calls.length, 1);

  const denied = clientFor([json({ code: 'own-ref' }), detail({ status: 'eligible' }), { code: 4001, message: 'inviter limit' }]);
  await assert.rejects(ensureRegistrationInvitation({ client: denied, session, registration }), error => error.code === 4001);
  assert.equal(denied.calls.length, 3);
});

test('throws when the post-bind relation does not confirm the requested ref', async () => {
  const client = clientFor([json({ code: 'own-ref' }), detail({ status: 'eligible' }), json({ accepted: true }), detail({ status: 'eligible' })]);
  await assert.rejects(ensureRegistrationInvitation({ client, session, registration }), /confirmation/i);
});
