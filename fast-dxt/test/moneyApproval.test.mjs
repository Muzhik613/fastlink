// helper.js withMoneyApproval (HO-261216-182846): only the session's env token rides on calls; the model's is dropped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { withMoneyApproval } from '../server/helper.js';

test('the env token replaces any token the model wrote, on the call and every batch step and branch', () => {
  const a = withMoneyApproval({ text: 'Send', moneyApproval: 'model', actions: [
    { name: 'fast_click', args: { id: '7', moneyApproval: 'model' } },
    { name: 'fast_key_press' },
    { ifFound: 'x', then: [{ name: 'fast_click', args: { text: 'Send' } }], else: [{ name: 'fast_type', args: { text: '\n' } }] },
  ] }, 'ENV');
  assert.equal(a.moneyApproval, 'ENV');
  assert.equal(a.actions[0].args.moneyApproval, 'ENV');
  assert.equal(a.actions[1].args.moneyApproval, 'ENV');
  assert.equal(a.actions[2].then[0].args.moneyApproval, 'ENV');
  assert.equal(a.actions[2].else[0].args.moneyApproval, 'ENV');
});
test('no env token: the model\'s is dropped everywhere', () => {
  const a = withMoneyApproval({ moneyApproval: 'model', actions: [{ name: 'fast_click', args: { moneyApproval: 'model' } }] }, undefined);
  assert.equal('moneyApproval' in a, false);
  assert.equal('moneyApproval' in a.actions[0].args, false);
});

// money-approve.js --order (HO-261217-012205): Alex's own "Zelle <who> $<amt>" order mints exactly that payment, once.
test('a direct order from alex mints one token for that payee and amount; anything else is refused', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-'));
  process.env.FASTLINK_MONEY_KEY_FILE = path.join(dir, 'money-key');
  const M = await import('../server/money-approve.js');
  M.initKey();
  const rec = (name, o) => { const f = path.join(dir, name + '.json'); fs.writeFileSync(f, JSON.stringify(o)); return f; };
  const now = Date.now();
  const good = rec('wa-ABC123', { from: 'alex', text: 'Zelle kolbasov $6', ts: now - 60_000 });
  const r = M.mintOrder(good, { now });
  const c = M.check(r.token, now);
  assert.equal(c.payee, 'kolbasov'); assert.equal(c.amount, 6); assert.equal(c.card, 'wa-ABC123'); assert.equal(c.site, 'bankofamerica.com');
  assert.equal(c.signedByThisMachine, true);
  assert.equal((fs.statSync(r.file).mode & 0o777), 0o600);
  const again = M.mintOrder(good, { now });
  assert.equal(again.reused, true); assert.equal(again.token, r.token);
  fs.unlinkSync(r.file);   // used and deleted: the same order never mints again
  assert.throws(() => M.mintOrder(good, { now }), /already approved once/);
  assert.equal(M.check(M.mintOrder(rec('wa-2', { from: 'alex', text: 'zelle Dr. Alex Kolbasov $1,250.50', ts: now }), { now }).token, now).amount, 1250.5);
  assert.throws(() => M.mintOrder(rec('wa-3', { from: 'someone', text: 'Zelle kolbasov $6', ts: now }), { now }), /not from alex/);
  assert.throws(() => M.mintOrder(rec('wa-4', { from: 'alex', text: 'please zelle kolbasov $6 and more', ts: now }), { now }), /start with "Zelle"/);
  assert.throws(() => M.mintOrder(rec('wa-5', { from: 'alex', text: 'Zelle kolbasov 6', ts: now }), { now }), /payee list/);
  assert.throws(() => M.mintOrder(rec('wa-6', { from: 'alex', text: 'Zelle kolbasov $6', ts: now - 27 * 3600_000 }), { now }), /older/);
  assert.throws(() => M.mintOrder(rec('wa-7', { from: 'alex', text: 'Zelle me $6', ts: now }), { now }), /too short/);
});

// spoken orders (HO-261219-121704 / -121728-8bxx): Alex's voice notes, garbled by the transcript, resolve to one payee
test('a voice order over two notes ("Zell, Menachem, Stavnice, 2.50" + "Two dollars and fifty cents.") mints that payment once', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-'));
  process.env.FASTLINK_MONEY_KEY_FILE = path.join(dir, 'money-key');
  const M = await import('../server/money-approve.js');
  M.initKey();
  const now = Date.now();
  const rec = (name, o) => { const f = path.join(dir, name + '.json'); fs.writeFileSync(f, JSON.stringify({ from: 'alex', ts: now - 60_000, ...o })); return f; };
  const payees = (list) => { const f = path.join(dir, `payees-${Math.random().toString(36).slice(2)}.json`); fs.writeFileSync(f, JSON.stringify(list)); return f; };
  const book = payees([{ name: 'Menachem Stavnitser', phone: '312-780-9231' }, { name: 'Menachem Kaplan' }, { name: 'Alex Kolbasov' }, { name: 'Lyuda' }]);
  fs.copyFileSync(book, M.contactsFile());        // the default list
  // shaped exactly like the alex-boss inbox records on his Mac (~/.local/state/alex-boss/inbox/wa-<id>.json)
  const real = (id, words, at) => { const f = path.join(dir, `wa-${id}.json`); fs.writeFileSync(f, JSON.stringify({ id, from: 'alex', text: `[audio ogg 4s]\n[voice note transcript] ${words}`, t: {}, receivedAt: at, deliveredAt: at + 900, handledAt: at + 5000 })); return f; };
  const a = real('3A35B5661C92337E73EB', 'Zell, Menachem, Stavnice, 2.50', now - 120_000);
  const b = real('3A7D7E9D318C4D04E3BD', 'Two dollars and fifty cents.', now - 100_000);
  const r = M.mintOrder([a, b], { now, payee: 'Menachem Stavnitser', amount: '2.50' });
  const c = M.check(r.token, now);
  assert.deepEqual([c.payee, c.amount, c.card, c.site, c.signedByThisMachine], ['Menachem Stavnitser', 2.5, 'wa-3A35B5661C92337E73EB', 'bankofamerica.com', true]);
  assert.deepEqual(r.ids, ['wa-3A35B5661C92337E73EB', 'wa-3A7D7E9D318C4D04E3BD']);
  assert.equal(M.mintOrder([b, a], { now }).reused, true);
  fs.unlinkSync(r.file);
  assert.throws(() => M.mintOrder([a, b], { now }), /already approved once/);
  assert.throws(() => M.mintOrder([b, rec('wa-n1', { transcript: 'Zelle Menachem Stavnitser two fifty' })], { now }), /wa-3A7D7E9D318C4D04E3BD was already approved/);   // no message reused in another order

  // the reader's own reading must agree with the records
  const x = rec('wa-x1', { transcript: 'Zell, Menachem, Stavnice, 2.50' });
  assert.throws(() => M.mintOrder([x], { now, payee: 'Menachem Kaplan' }), /not what the order says/);
  assert.throws(() => M.mintOrder([x], { now, amount: '25' }), /not what the order says/);
  assert.equal(M.check(M.mintOrder([x], { now, amount: '$2.50' }).token, now).amount, 2.5);   // one note is enough when it is clear

  // the record's own id must be its file name; an audio line with no transcript is no order
  fs.writeFileSync(path.join(dir, 'wa-AAA.json'), JSON.stringify({ id: 'BBB', from: 'alex', text: 'Zelle Menachem Stavnitser $3', receivedAt: now }));
  assert.throws(() => M.mintOrder([path.join(dir, 'wa-AAA.json')], { now }), /not its file name/);
  fs.writeFileSync(path.join(dir, 'wa-CCC.json'), JSON.stringify({ id: 'CCC', from: 'alex', text: '[audio ogg 4s]', receivedAt: now }));
  assert.throws(() => M.mintOrder([path.join(dir, 'wa-CCC.json')], { now }), /no text or transcript/);
  assert.throws(() => M.mintOrder([real('DDD', 'Zell, Menachem, Stavnice, 2.50', now - 27 * 3600_000)], { now }), /older/);   // receivedAt is the time
  assert.equal(M.mintOrder([real('EEE', 'Zelle Menachem Stavnitser $5', now - 25 * 3600_000)], { now }).amount, '5');   // given before Shabbos, paid after

  // negatives: unclear → refused (ask him)
  const no = (files, re, o = {}) => assert.throws(() => M.mintOrder(files, { now, ...o }), re);
  no([rec('wa-n2', { transcript: 'Zell, Menachem, Stavnice, 2.50' })], /matches 2 known payees/, { contacts: payees([{ name: 'Menachem Stavnitser' }, { name: 'Menachem Stavnitzer' }]) });
  no([rec('wa-n3', { transcript: 'Zell, Menachem, Stavnice, 2.50', ts: now - 90_000 }), rec('wa-n4', { transcript: 'Twenty five dollars.' })], /disagree/);
  no([rec('wa-n5', { transcript: 'Zell, Menachem, Stavnice' })], /no amount/);
  no([rec('wa-n6', { transcript: 'Zell, Menachem, 2.50' })], /no known payee/);                   // first name only: every word of a payee's name must be said
  no([rec('wa-n7', { transcript: 'Zelle Moshe Goldberg 2.50' })], /no known payee/);
  no([rec('wa-n8', { transcript: 'Zelle Menachem Stavnitser two fifty' })], /unclear/);            // bare spoken number
  no([rec('wa-n9', { transcript: "Don't Zelle Menachem Stavnitser 2.50" })], /start with "Zelle"|not a plain order/);
  no([rec('wa-n10', { transcript: 'Zelle Menachem Stavnitser 2.50, or maybe 3' })], /not a plain order/);
  no([rec('wa-n11', { transcript: 'Should I zelle Menachem Stavnitser 2.50?' })], /start with "Zelle"|not a plain order/);
  no([rec('wa-n12', { transcript: 'Menachem Stavnitser 2.50' })], /start with "Zelle"/);
  no([rec('wa-n13', { transcript: 'Zelle Menachem Stavnitser', ts: now - 30 * 60_000 }), rec('wa-n14', { transcript: '2.50' })], /min apart/);
  no([rec('wa-n15', { from: 'menachem', transcript: 'Zelle Menachem Stavnitser 2.50' })], /not from alex/);
  no([rec('wa-n16', { transcript: 'Zelle Menachem Stavnitser 2.50', ts: now - 27 * 3600_000 })], /older/);
});
test('amountsIn reads digits and spoken amounts', async () => {
  const { amountsIn } = await import('../server/money-approve.js');
  assert.deepEqual(amountsIn('Zell, Menachem, Stavnice, 2.50'), [250]);
  assert.deepEqual(amountsIn('Two dollars and fifty cents.'), [250]);
  assert.deepEqual(amountsIn('one hundred twenty five dollars'), [12500]);
  assert.deepEqual(amountsIn('a thousand dollars'), [100000]);
  assert.deepEqual(amountsIn('fifty cents'), [50]);
  assert.deepEqual(amountsIn('$1,250.50'), [125050]);
  assert.deepEqual(amountsIn('two dollars fifty'), [250]);
  assert.ok(amountsIn('two fifty').every(Number.isNaN));
  assert.deepEqual(amountsIn('Zelle a friend'), []);
});

test('a few hundred contacts with near-duplicate names: exactly one payee or a refusal', async () => {
  const { readSpoken } = await import('../server/money-approve.js');
  const first = ['Moshe', 'Yosef', 'David', 'Chaim', 'Shmuel', 'Avraham', 'Yaakov', 'Menachem', 'Mendel', 'Mendy', 'Sarah', 'Rivka', 'Leah', 'Rachel', 'Alex', 'Anna', 'Lyuda', 'Boris'];
  const last = ['Cohen', 'Levi', 'Goldberg', 'Friedman', 'Stavitsky', 'Stein', 'Schwartz', 'Kaplan', 'Katz', 'Rosen', 'Turetsky', 'Kolbasov', 'Feldman', 'Weiss', 'Stavsky', 'Novak', 'Shapiro'];
  const book = first.flatMap((f) => last.map((l) => ({ name: `${f} ${l}`, phone: '773-555-0100' })));   // 306 contacts
  book.push({ name: 'Menachem Stavnitser', phone: '312-780-9231' }, { name: 'MENACHEM STAVNITSER' }, { name: 'Menachem' }, { name: 'Mendel Stavnitser' });
  assert.ok(book.length > 300);
  const today = ['Zell, Menachem, Stavnice, 2.50', 'Two dollars and fifty cents.'];
  // the same person twice (Google + bank) is one payee; a bare "Menachem" contact loses to the fuller name he said
  assert.deepEqual(readSpoken(today, book), { payee: 'Menachem Stavnitser', amount: '2.50' });
  // a real near-duplicate of the full name: ambiguous → refused
  assert.throws(() => readSpoken(today, [...book, { name: 'Menachem Stavnitzer' }]), /matches 2 known payees/);
  // a first name alone is ambiguous among the many Menachems → refused
  assert.throws(() => readSpoken(['Zelle Menachem 2.50'], book), /no known payee|matches \d+ known payees/);
  assert.deepEqual(readSpoken(['Zelle Boris Kolbasov $40'], book), { payee: 'Boris Kolbasov', amount: '40' });
  // a fuller listed name he did not say is a rival; words he said that are not the payee's name make it unclear
  assert.throws(() => readSpoken(today, [...book, { name: 'Menachem Stavnitser Jr' }]), /matches 2 known payees/);
  assert.throws(() => readSpoken(today, [{ name: 'Menachem' }, { name: 'Boris Kolbasov' }]), /not Menachem's name \(stavnice\)/);
  assert.throws(() => readSpoken(['Zelle Boris Kolbasov now $40'], book), /not Boris Kolbasov's name \(now\)/);
});
