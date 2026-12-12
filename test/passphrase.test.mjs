import test from 'node:test';
import assert from 'node:assert/strict';
import { MIN_PASSPHRASE_LENGTH, WORDS, generatePassphrase, ratePassphrase } from '../public/passphrase.js';

test('the word list is the 1285 distinct lowercase words the generator draws from', () => {
  assert.equal(WORDS.length, 1285);
  assert.equal(new Set(WORDS).size, WORDS.length);
  assert.ok(WORDS.every(w => /^[a-z]+$/.test(w)));
  assert.equal(MIN_PASSPHRASE_LENGTH, 12);
});

test('generatePassphrase makes dash-joined list words, at least 4 distinct, clamped to 1..32', () => {
  const set = new Set(WORDS);
  for (let i = 0; i < 50; i++) {
    const words = generatePassphrase().split('-');
    assert.equal(words.length, 6);
    assert.ok(words.every(w => set.has(w)));
    assert.ok(new Set(words).size >= 4);
  }
  assert.equal(generatePassphrase(0).split('-').length, 1);
  assert.equal(generatePassphrase(-5).split('-').length, 1);
  assert.equal(generatePassphrase(99).split('-').length, 32);
  assert.equal(generatePassphrase(3.9).split('-').length, 3);
  assert.equal(generatePassphrase(NaN).split('-').length, 6);
  assert.notEqual(generatePassphrase(), generatePassphrase());
});

test('every generated passphrase rates Very strong and ok, even at 32 words', () => {
  for (let i = 0; i < 50; i++) {
    const r = ratePassphrase(generatePassphrase());
    assert.deepEqual([r.score, r.label, r.ok, r.hint], [4, 'Very strong', true, '']);
  }
  assert.equal(ratePassphrase(generatePassphrase(32)).score, 4);
  assert.equal(ratePassphrase(generatePassphrase(32)).ok, true);
});

test('weak passphrases are not ok', () => {
  const weak = [
    '', 'short', 'password1234', 'P@ssw0rd2024!', 'aaaaaaaaaaaaaaaa', 'abcdefghijklmnop', 'qwertyuiopasdfgh',
    '1234567890123', 'a1b2c3d4e5f6g7h8', 'dog1 dog2 dog3 dog4', 'apple banana cherry grape',
    'abcabcabcabcabc', 'iloveyouiloveyou',
    // extras: hand-typed phrases and a short run of list words an attacker can enumerate
    'ilikemydogalot', 'the the the the the', 'qwe asd zxc rty', '1q2w3e4r5t6y', 'aAbBcCdD1234', 'tree house river stone',
  ];
  for (const text of weak) {
    const r = ratePassphrase(text);
    assert.equal(r.ok, false, `${JSON.stringify(text)} should not be ok (score ${r.score})`);
    assert.notEqual(r.hint, '', text);
  }
});

test('strong passphrases are ok', () => {
  for (const text of ['Tangerine-Volcano-47-Ruckus', 'quiet ferret juggles 9 brass lamps', 'vX7#pQ2!mZ9&kL4@']) {
    const r = ratePassphrase(text);
    assert.equal(r.ok, true, `${text} should be ok (score ${r.score})`);
    assert.ok(r.score >= 3);
    assert.equal(r.hint, '');
  }
  // The famous xkcd phrase: ok here (no dictionary to know it's famous), but never rated below Fair.
  assert.ok(ratePassphrase('correct horse battery staple').score >= 2);
});

test('hints and labels', () => {
  assert.equal(ratePassphrase('').score, 0);
  assert.equal(ratePassphrase('short').hint, 'Use at least 12 characters.');
  assert.equal(ratePassphrase('aaaaaaaaaaaaaaaa').hint, 'Add more words or characters that don’t follow a pattern.');
  assert.equal(ratePassphrase('short').label, 'Very weak');
  // Under 12 characters caps at Fair however random it looks.
  assert.ok(ratePassphrase('vX7#pQ2!mZ9').score <= 2);
  assert.equal(ratePassphrase('vX7#pQ2!mZ9').ok, false);
  assert.deepEqual(ratePassphrase(undefined), ratePassphrase(''));
});

test('only the first 128 characters are rated, but the verdict still applies to the whole', () => {
  const tail = 'x'.repeat(500);
  assert.equal(ratePassphrase('vX7#pQ2!mZ9&kL4@' + tail).ok, true);
  assert.equal(ratePassphrase('a'.repeat(500)).ok, false);
});
