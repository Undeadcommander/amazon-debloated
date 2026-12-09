import test from 'node:test';
import assert from 'node:assert/strict';
import * as c from '../public/crypto.js';

const ACCOUNT = '0123456789abcdef';
const PASS = 'a long enough passphrase';
const bundle = c.createKeyBundle(ACCOUNT, PASS, c.MIN_ITERATIONS);

test('recovery keys are 7 groups of 4, survive sloppy typing, and catch typos', async () => {
  const raw = crypto.getRandomValues(new Uint8Array(16));
  const key = await c.formatRecoveryKey(raw);
  assert.match(key, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){6}$/);
  assert.deepEqual(await c.parseRecoveryKey(key.toLowerCase().replace(/-/g, ' ')), raw);
  assert.deepEqual(await c.parseRecoveryKey(key.replace(/0/g, 'O').replace(/1/g, 'l')), raw, 'O and l read as 0 and 1');
  const typo = key.slice(0, 5) + (key[5] === 'A' ? 'B' : 'A') + key.slice(6);
  await assert.rejects(c.parseRecoveryKey(typo), { code: 'invalid-recovery-key' });
  await assert.rejects(c.parseRecoveryKey('ABCD-EFGH'), { code: 'invalid-recovery-key' });
  assert.equal(c.looksLikeRecoveryKey(key), true);
  assert.equal(c.looksLikeRecoveryKey(PASS), false);
});

test('a wrong secret is told apart from damaged keys', async () => {
  const { keys, recoveryKey } = await bundle;
  await assert.rejects(c.unlock(keys, ACCOUNT, 'not the right passphrase'), { code: 'wrong-passphrase' });
  const other = await c.formatRecoveryKey(new Uint8Array(16));
  await assert.rejects(c.unlock(keys, ACCOUNT, other), { code: 'wrong-recovery-key' });
  await assert.rejects(c.unlock(keys, ACCOUNT, `${recoveryKey.slice(0, -1)}${recoveryKey.endsWith('A') ? 'B' : 'A'}`), { code: 'invalid-recovery-key' }, 'a typo in a recovery key says so');
  const damaged = { ...keys, pass: { ...keys.pass, wrapped: { ...keys.pass.wrapped, ct: keys.pass.check.ct } } };
  await assert.rejects(c.unlock(damaged, ACCOUNT, PASS), { code: 'corrupt' });
  assert.equal((await c.unlock(keys, ACCOUNT, PASS)).extractable, false, 'the device copy can never be read out');
  await assert.rejects(c.createKeyBundle(ACCOUNT, 'too short', c.MIN_ITERATIONS), { code: 'weak-passphrase' });
});

test('key records from the server are validated, and newer formats are recognised', async () => {
  const { keys } = await bundle;
  assert.deepEqual(c.parseKeys({ ...keys, extra: 'dropped' }), keys);
  assert.throws(() => c.parseKeys({ ...keys, v: 2 }), { code: 'unsupported' });
  assert.throws(() => c.parseKeys({ ...keys, keyId: 'x' }), { code: 'corrupt' });
  assert.throws(() => c.parseKeys({ ...keys, pass: { ...keys.pass, iterations: 1000 } }), { code: 'corrupt' }, 'a weakened KDF is refused');
  assert.throws(() => c.parseKeys(null), { code: 'corrupt' });
});

test('the state envelope is bound to its account, key and revision, and its size is padded', async () => {
  const { keys, dek } = await bundle;
  const state = { products: [{ id: 'B000000001', title: 'Secret lamp' }] };
  const env = await c.encryptState(dek, ACCOUNT, keys.keyId, 5, state);
  assert.deepEqual(Object.keys(env), ['v', 'keyId', 'iv', 'ct']);
  assert.ok(!JSON.stringify(env).includes('Secret'));
  assert.deepEqual(await c.decryptState(dek, ACCOUNT, keys.keyId, 5, env), state);
  for (const [account, rev] of [['fedcba9876543210', 5], [ACCOUNT, 4], [ACCOUNT, 6]]) await assert.rejects(c.decryptState(dek, account, keys.keyId, rev, env), { code: 'corrupt' });
  await assert.rejects(c.decryptState(dek, ACCOUNT, 'y'.repeat(16), 5, env), { code: 'corrupt' });
  await assert.rejects(c.decryptState(dek, ACCOUNT, keys.keyId, 5, { ...env, v: 2 }), { code: 'unsupported' });
  const small = await c.encryptState(dek, ACCOUNT, keys.keyId, 1, { products: [] });
  const bigger = await c.encryptState(dek, ACCOUNT, keys.keyId, 1, { products: Array.from({ length: 20 }, (_, i) => ({ id: `B00000000${i}`, title: 'x' })) });
  assert.equal(small.ct.length, bigger.ct.length, 'sizes only show in 4 KB steps');
});

test('a new passphrase or recovery key re-wraps the same data key', async () => {
  const { keys, dek, recoveryKey } = await bundle;
  const changed = await c.changePassphrase(keys, ACCOUNT, dek, 'the new passphrase here', c.MIN_ITERATIONS);
  assert.equal(changed.keyId, keys.keyId);
  await assert.rejects(c.unlock(changed, ACCOUNT, PASS), { code: 'wrong-passphrase' });
  const key = await c.unlock(changed, ACCOUNT, 'the new passphrase here');
  const env = await c.encryptState(dek, ACCOUNT, keys.keyId, 1, { a: 1 });
  assert.deepEqual(await c.decryptState(key, ACCOUNT, keys.keyId, 1, env), { a: 1 });
  assert.equal(await c.readRecoveryKey(changed, ACCOUNT, key), recoveryKey);
  const regen = await c.regenerateRecoveryKey(keys, ACCOUNT, dek);
  assert.notEqual(regen.recoveryKey, recoveryKey);
  await assert.rejects(c.unlock(regen.keys, ACCOUNT, recoveryKey), { code: 'wrong-recovery-key' });
  assert.equal((await c.unlock(regen.keys, ACCOUNT, regen.recoveryKey)).type, 'secret');
});

test('the device key store keeps only non-extractable keys and forgets them', async () => {
  const store = c.createKeyStore({}); // no IndexedDB: memory only
  const { keys, dek } = await bundle;
  await store.save(ACCOUNT, { key: dek, keyId: keys.keyId });
  assert.equal((await store.load(ACCOUNT)).keyId, keys.keyId);
  await store.forgetIf(ACCOUNT, 'another-key-id-1234');
  assert.ok(await store.load(ACCOUNT), 'a newer key is kept');
  await store.forgetAll();
  assert.equal(await store.load(ACCOUNT), null);
  const extractable = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  await assert.rejects(store.save(ACCOUNT, { key: extractable, keyId: keys.keyId }));
});
