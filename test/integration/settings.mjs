// Run against the empty admin account created by d1-integration.sh.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const port = Number(process.argv[2]);
assert(Number.isInteger(port) && port > 0 && port <= 65535);
const base = 'http://127.0.0.1:' + port;
let session = '';
function post(path, body, ajax = false) {
  return fetch(base + path, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams(body),
    headers: { Origin: base, Cookie: session, ...(ajax ? { 'X-Requested-With': 'fetch' } : {}) },
  });
}
async function savedPage(panel) {
  const res = await fetch(base + '/admin/settings?panel=' + panel, { headers: { Cookie: session } });
  assert.equal(res.status, 200);
  return res.text();
}
const setup = await post('/admin/setup', {
  admin_password: randomUUID(), store_name: 'Fixture shop', time_zone: 'UTC',
});
assert.equal(setup.status, 303);
session = setup.headers.getSetCookie().find(value => value.startsWith('admin_session=')).split(';')[0];

const badStore = await post('/admin/settings', {
  _action: 'save_store', store_name: 'Unsaved shop', time_zone: 'Invalid/Timezone',
});
assert.equal(badStore.status, 400);
assert.match(await badStore.text(), /value="Unsaved shop"/);
assert.match(await savedPage('general'), /value="Fixture shop"/);

const emails = [
  ['_action', 'save_email'], ['email_provider', 'resend'], ['email_from', 'store@example.com'],
  ['email_notify_to', 'first@example.com'], ['email_notify_to', 'second@example.com'],
];
const good = await post('/admin/settings', emails, true);
assert.equal(good.status, 200);
const newSecret = randomUUID();
const badEmail = await post('/admin/settings', [
  ...emails, ['email_notify_to', 'invalid-address'], ['secret:resend_api_key', newSecret],
]);
assert.equal(badEmail.status, 400);
const draft = await badEmail.text();
for (const email of ['first@example.com', 'second@example.com', 'invalid-address']) {
  assert(draft.includes('value="' + email + '"'));
}
assert(!draft.includes(newSecret));
const invalidRecovery = await post('/admin/settings', [
  ...emails, ['admin_recovery_email', 'invalid'], ['email_notify_to', 'unsaved@example.com'],
], true);
assert.equal(invalidRecovery.status, 400);
const saved = await savedPage('email');
assert(!saved.includes('unsaved@example.com'));
assert.match(saved, /value="second@example.com"/);

for (const [action, field, value] of [
  ['save_wechatpay', 'wechatpay_payment_url', 'weixin://wxpay/example'],
  ['save_alipay', 'alipay_payment_url', 'https://example.com/payment'],
]) {
  assert.equal((await post('/admin/settings', { _action: action, [field]: value }, true)).status, 200);
}
const payments = await savedPage('payments');
assert(payments.includes('value="weixin://wxpay/example"'));
assert(payments.includes('value="https://example.com/payment"'));
const stale = await post('/admin/settings', { _action: 'save_direct_wallets', networks_revision: 'stale' }, true);
assert.equal(stale.status, 409);
assert.match(await savedPage('payments'), /USDT Test EVM/);
console.log('Settings integration passed: grouped saves, recipient drafts, secret redaction and wallet isolation.');
