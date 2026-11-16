// End-to-end API tests against a separate "monexp_test" database (your real data is never touched).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import request from 'supertest';

process.env.JWT_SECRET ||= 'test-secret-test-secret-test-secret-123';
const { config } = await import('../src/config.js');
config.jwtSecret = process.env.JWT_SECRET;
config.loginRateLimit = 1000; // these tests sign in many times; the limit itself is tested in web.test.js
const { createApp } = await import('../src/app.js');
const { User } = await import('../src/models/index.js');
const { seedSampleData } = await import('./fixtures/load-sample.js');

const TEST_DB = process.env.MONGODB_URI_TEST || 'mongodb://localhost:27017/monexp_test';
const app = createApp();
const agent = request.agent(app); // keeps the login cookie between requests
const LOGIN = { identifier: 'test@example.com', password: 'test-password-1' };

before(async () => {
  await mongoose.connect(TEST_DB);
  assert.match(mongoose.connection.name, /_test$/, 'refusing to run API tests against a non-test database');
  await mongoose.connection.dropDatabase();
  const user = await User.create({ email: LOGIN.identifier, phone: '9876543210', passwordHash: await bcrypt.hash(LOGIN.password, 4) });
  await seedSampleData(user._id);
});

after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

test('API needs a login', async () => {
  const res = await request(app).get('/api/months/2026-10');
  assert.equal(res.status, 401);
});

test('wrong password is rejected, right one signs in', async () => {
  assert.equal((await request(app).post('/api/auth/login').send({ ...LOGIN, password: 'nope-nope' })).status, 401);
  const res = await agent.post('/api/auth/login').send(LOGIN);
  assert.equal(res.status, 200);
  assert.match(res.headers['set-cookie'][0], /monexp_session=.*HttpOnly/);
  assert.equal((await agent.get('/api/auth/me')).body.email, LOGIN.identifier);
  // A display name: tidied, kept, and cleared with ''; odd characters are refused.
  assert.equal((await agent.get('/api/auth/me')).body.name, '');
  assert.equal((await agent.patch('/api/auth/me').send({ name: '  Sarangan   E ' })).body.name, 'Sarangan E');
  assert.equal((await agent.patch('/api/auth/me').send({ name: '<b>x</b>' })).status, 400);
  assert.equal((await agent.patch('/api/auth/me').send({ name: 'x'.repeat(41) })).status, 400);
  assert.equal((await agent.patch('/api/auth/me').send({ name: '' })).body.name, '');
  // Mobile number works too.
  assert.equal((await request(app).post('/api/auth/login').send({ identifier: '+91 98765 43210', password: LOGIN.password })).status, 200);
});

test('OTP sign-in: off unless DEV_OTP is set, then needs “Send OTP” first and the right code', async () => {
  const saved = config.devOtp;
  try {
    config.devOtp = '';
    assert.equal((await request(app).get('/api/auth/otp')).body.enabled, false);
    assert.equal((await request(app).post('/api/auth/otp/request').send({ identifier: LOGIN.identifier })).status, 400);

    config.devOtp = '123456';
    const otpAgent = request.agent(app);
    // Verifying before asking for an OTP doesn't work.
    assert.equal((await otpAgent.post('/api/auth/otp/verify').send({ identifier: LOGIN.identifier, otp: '123456' })).status, 401);
    // Unknown accounts and bad input are refused.
    assert.equal((await otpAgent.post('/api/auth/otp/request').send({ identifier: 'nobody@example.com' })).status, 404);
    assert.equal((await otpAgent.post('/api/auth/otp/request').send({ identifier: 'not-an-email' })).status, 400);

    // By email
    const sent = await otpAgent.post('/api/auth/otp/request').send({ identifier: LOGIN.identifier });
    assert.deepEqual(sent.body, { sentTo: 't•••@example.com', demo: true });
    assert.equal((await otpAgent.post('/api/auth/otp/verify').send({ identifier: LOGIN.identifier, otp: '111111' })).status, 401);
    const ok = await otpAgent.post('/api/auth/otp/verify').send({ identifier: LOGIN.identifier, otp: '123456' });
    assert.equal(ok.status, 200);
    assert.equal((await otpAgent.get('/api/auth/me')).body.email, LOGIN.identifier);
    // The same OTP can't be used twice.
    assert.equal((await request(app).post('/api/auth/otp/verify').send({ identifier: LOGIN.identifier, otp: '123456' })).status, 401);

    // By mobile number, and too many wrong tries cancel the OTP.
    assert.equal((await request(app).post('/api/auth/otp/request').send({ identifier: '9876543210' })).body.sentTo, '•••••• 3210');
    for (let i = 0; i < 5; i++) await request(app).post('/api/auth/otp/verify').send({ identifier: '9876543210', otp: '000000' });
    assert.equal((await request(app).post('/api/auth/otp/verify').send({ identifier: '9876543210', otp: '123456' })).status, 401);
  } finally {
    config.devOtp = saved;
  }
});

test('month view has the calculated totals', async () => {
  const res = await agent.get('/api/months/2026-10');
  assert.equal(res.status, 200);
  assert.equal(res.body.exists, true);
  assert.equal(res.body.totals.balance, 10534);
  assert.equal(res.body.totals.balanceInclPeople, 16053);
});

test('mark a bill paid, then undo', async () => {
  const before = (await agent.get('/api/months/2026-10')).body;
  const netflix = before.bills.find((b) => b.name === 'Netflix');
  const res = await agent.patch(`/api/bills/${netflix.id}`).send({ status: 'paid' });
  assert.equal(res.status, 200);
  assert.equal(res.body.message, 'Netflix marked paid');
  assert.equal((await agent.get('/api/months/2026-10')).body.totals.unpaidCount, 2);

  assert.equal((await agent.post(`/api/undo/${res.body.undoToken}`)).status, 200);
  const after2 = (await agent.get('/api/months/2026-10')).body;
  assert.equal(after2.totals.unpaidCount, 3);
  assert.equal(after2.bills.find((b) => b.name === 'Netflix').id, netflix.id);
});

test('edit a card bill total stores my spends', async () => {
  const card = (await agent.get('/api/cards')).body.find((c) => c.name === 'HDFC Swiggy');
  assert.equal((await agent.put(`/api/months/2026-10/cards/${card.id}/bill`).send({ total: '3,000' })).status, 200);
  const view = (await agent.get('/api/months/2026-10')).body;
  assert.equal(view.cards.find((c) => c.id === card.id).total, 3000);
  assert.equal(view.totals.toPay, 55466 - 2474 + 3000);
});

test('add a new spend on top of a card’s existing spends', async () => {
  const card = (await agent.get('/api/cards')).body.find((c) => c.name === 'HDFC Swiggy');
  const before = (await agent.get('/api/months/2026-10')).body.cards.find((c) => c.id === card.id).spends;
  const res = await agent.put(`/api/months/2026-10/cards/${card.id}/bill`).send({ add: '321' });
  assert.equal(res.status, 200);
  assert.equal(res.body.message, `₹321 added to HDFC Swiggy spends · now ₹${(before + 321).toLocaleString('en-IN')}`);
  assert.equal((await agent.get('/api/months/2026-10')).body.cards.find((c) => c.id === card.id).spends, before + 321);
  assert.equal((await agent.put(`/api/months/2026-10/cards/${card.id}/bill`).send({ add: 0 })).status, 400);
  await agent.post(`/api/undo/${res.body.undoToken}`);
  assert.equal((await agent.get('/api/months/2026-10')).body.cards.find((c) => c.id === card.id).spends, before);
});

test('money must be whole rupees', async () => {
  for (const amount of [-5, 12.5, 'abc']) {
    const res = await agent.post('/api/months/2026-10/bills').send({ name: 'Test', category: 'fam', amount });
    assert.equal(res.status, 400, `amount ${amount} should be rejected`);
  }
});

test('November is empty; roll over copies bills and carries chosen people items', async () => {
  const empty = (await agent.get('/api/months/2026-11')).body;
  assert.equal(empty.exists, false);
  assert.equal(empty.rolloverFrom, '2026-10');
  const mohan = empty.carryCandidates.find((r) => r.name.startsWith('Vinod'));
  assert.ok(mohan);
  assert.ok(!empty.carryCandidates.some((r) => r.planId), 'plan entries carry on their own');

  const res = await agent.post('/api/months/2026-11').send({ mode: 'rollover', carryIds: [mohan.id] });
  assert.equal(res.status, 201);
  const nov = res.body.month;
  assert.equal(nov.budget, 66000);
  assert.ok(nov.bills.every((b) => b.status === 'unpaid'));
  assert.ok(!nov.bills.some((b) => b.name.startsWith('Super money')), 'closed card dropped');
  assert.deepEqual(nov.bills.find((b) => b.name === 'Dad').inst, { n: 35, total: 40, ongoing: false });
  assert.deepEqual(nov.receivables.map((r) => r.name).sort(), ['Arun · gym (₹3,500 total)', 'Vinod · trip advance']);

  // The original is marked as moved in October.
  const oct = (await agent.get('/api/months/2026-10')).body;
  assert.equal(oct.receivables.find((r) => r.id === mohan.id).status, 'moved');

  // Deleting the carried copy puts October's back to pending.
  const copy = nov.receivables.find((r) => r.name.startsWith('Vinod'));
  assert.equal((await agent.delete(`/api/people-entries/${copy.id}`)).status, 200);
  assert.equal((await agent.get('/api/months/2026-10')).body.receivables.find((r) => r.id === mohan.id).status, 'pending');
});

test('adding to a month that does not exist sets it up first', async () => {
  const res = await agent.post('/api/months/2026-12/sudden').send({ name: 'Phone repair', amount: 1500, mode: 'Cash', date: '2026-12-03' });
  assert.equal(res.status, 201);
  const dec = (await agent.get('/api/months/2026-12')).body;
  assert.equal(dec.exists, true);
  assert.equal(dec.totals.sudden, 1500);
  // A note only by default; switched on in Profile, it comes off the balance too.
  assert.equal(dec.totals.suddenInBudget, false);
  assert.equal((await agent.patch('/api/auth/prefs').send({ suddenInBudget: 'yes' })).status, 400);
  assert.equal((await agent.patch('/api/auth/prefs').send({ suddenInBudget: true })).body.prefs.suddenInBudget, true);
  const counted = (await agent.get('/api/months/2026-12')).body.totals;
  assert.deepEqual([counted.suddenInBudget, counted.balance], [true, dec.totals.balance - 1500]);
  await agent.patch('/api/auth/prefs').send({ suddenInBudget: null, dailyLimit: null, navOrder: null, navHidden: [] }); // back to the default (a note only)
  const bad = await agent.post('/api/months/2026-12/sudden').send({ name: 'x', amount: 1, mode: 'Cash', date: '2026-11-30' });
  assert.equal(bad.status, 400);
});

test('friend EMI: add, mark received in a month, people stats', async () => {
  const card = (await agent.get('/api/cards')).body.find((c) => c.name === 'Amazon Pay ICICI');
  const mani = (await agent.get('/api/people')).body.find((p) => p.name === 'Ajay');
  const add = await agent.post('/api/emis').send({ cardId: card.id, item: 'iPhone', forWho: 'friend', personId: mani.id, monthly: 5000, totalMonths: 12, atYm: '2026-10', alreadyPaid: 2 });
  assert.equal(add.status, 201);
  assert.equal(add.body.startYm, '2026-08');

  const recv = (await agent.get('/api/months/2026-10')).body.receivables.find((r) => r.emiId === add.body.id);
  assert.deepEqual([recv.amount, recv.status, recv.inst.n], [5000, 'pending', 3]);
  await agent.patch(`/api/months/2026-10/emis/${add.body.id}`).send({ received: 'done' });

  const stats = (await agent.get('/api/people?at=2026-10')).body.find((p) => p.name === 'Ajay');
  assert.equal(stats.runningEmis, 1);
  assert.equal(stats.leftToRecover, 5000 * 9); // 10 left incl. October, October already received
  assert.equal(stats.receivedSoFar, 6000 + 5000);
  assert.equal((await agent.delete(`/api/people/${mani.id}`)).status, 409);
});

test('cards in use cannot be deleted; year and installments endpoints work', async () => {
  const axis = (await agent.get('/api/cards')).body.find((c) => c.name === 'Flipkart Axis');
  assert.equal((await agent.delete(`/api/cards/${axis.id}`)).status, 409);
  const year = (await agent.get('/api/years/2026')).body;
  assert.ok(year.trackedCount >= 10);
  const inst = (await agent.get('/api/installments?at=2026-10')).body;
  assert.equal(inst[0].endYm <= inst.at(-1).endYm, true);
});

test('edit every field of a bill', async () => {
  const oct = (await agent.get('/api/months/2026-10')).body;
  const yt = oct.bills.find((b) => b.name === 'YouTube');
  const res = await agent.patch(`/api/bills/${yt.id}`).send({ name: 'YouTube Premium', amount: '149', category: 'sub', dueDay: 20, note: 'Family plan' });
  assert.equal(res.status, 200);
  const b = (await agent.get('/api/months/2026-10')).body.bills.find((x) => x.id === yt.id);
  assert.deepEqual([b.name, b.amount, b.dueDay, b.note], ['YouTube Premium', 149, 20, 'Family plan']);
  assert.equal((await agent.patch(`/api/bills/${yt.id}`).send({ dueDay: 40 })).status, 400);
  await agent.post(`/api/undo/${res.body.undoToken}`);
});

test('itemised card spends add to and come off “my spends”', async () => {
  const card = (await agent.get('/api/cards')).body.find((c) => c.name === 'Amazon Pay ICICI');
  const cardOf = async () => (await agent.get('/api/months/2026-10')).body.cards.find((c) => c.id === card.id);
  const before = await cardOf();
  assert.deepEqual([before.itemised, before.notItemised], [0, before.spends]);

  const add = await agent.post(`/api/months/2026-10/cards/${card.id}/spends`).send({ name: 'Supermarket', amount: 321, date: '2026-10-10' });
  assert.equal(add.status, 201);
  assert.equal(add.body.message, 'Supermarket ₹321 added to Amazon Pay ICICI');
  const after = await cardOf();
  assert.equal(after.spends, before.spends + 321);
  assert.deepEqual(after.items.map((i) => [i.name, i.amount, i.date]), [['Supermarket', 321, '2026-10-10']]);
  assert.deepEqual([after.itemised, after.notItemised], [321, before.spends]);

  // "My spends" can't be set below what's itemised.
  assert.equal((await agent.put(`/api/months/2026-10/cards/${card.id}/bill`).send({ spends: 100 })).status, 400);
  assert.equal((await agent.post(`/api/months/2026-10/cards/${card.id}/spends`).send({ name: 'x', amount: 5, date: '2026-09-30' })).status, 400);

  assert.equal((await agent.delete(`/api/card-spends/${after.items[0].id}`)).status, 200);
  const removed = await cardOf();
  assert.deepEqual([removed.spends, removed.items.length], [before.spends, 0]);
});

test('edit EMI details, including switching it from a friend to me', async () => {
  const card = (await agent.get('/api/cards')).body.find((c) => c.name === 'HDFC Swiggy');
  const balaji = (await agent.get('/api/people')).body.find((p) => p.name === 'Kiran');
  const add = await agent.post('/api/emis').send({ cardId: card.id, item: 'Laptop', forWho: 'friend', personId: balaji.id, monthly: 4000, totalMonths: 6, startYm: '2026-11' });
  const res = await agent.patch(`/api/emis/${add.body.id}`).send({ item: 'MacBook', forWho: 'me', totalMonths: 12, startYm: '2026-12' });
  assert.equal(res.status, 200);
  assert.deepEqual([res.body.item, res.body.forWho, res.body.personId, res.body.totalMonths, res.body.startYm], ['MacBook', 'me', null, 12, '2026-12']);
  assert.equal((await agent.patch(`/api/emis/${add.body.id}`).send({ forWho: 'friend' })).status, 400);
  await agent.delete(`/api/emis/${add.body.id}`);
});

test('installment plans add, change and remove their monthly rows from the viewed month on', async () => {
  const people = (await agent.get('/api/people')).body;
  const mohan = people.find((p) => p.name === 'Vinod');
  // An "out" plan started in October: a bill appears in October and in the later months that exist.
  const add = await agent.post('/api/plans').send({ name: 'Sister · college fees', direction: 'out', category: 'fam', monthly: 5000, totalInstallments: 3, alreadyPaid: 0, atYm: '2026-10' });
  assert.equal(add.status, 201);
  assert.equal(add.body.startYm, '2026-10');
  const billIn = async (ym) => (await agent.get(`/api/months/${ym}`)).body.bills.find((b) => b.planId === add.body.id);
  assert.deepEqual((await billIn('2026-10')).inst, { n: 1, total: 3, ongoing: false });
  assert.equal((await billIn('2026-10')).amount, 5000);
  assert.equal(await billIn('2026-09'), undefined, 'earlier months untouched');

  // Pay October, then raise the amount from October: October stays (paid), later unpaid ones change.
  await agent.patch(`/api/bills/${(await billIn('2026-10')).id}`).send({ status: 'paid' });
  assert.equal((await agent.patch(`/api/plans/${add.body.id}`).send({ monthly: 6000, atYm: '2026-10', amountScope: 'future' })).status, 200);
  assert.equal((await billIn('2026-10')).amount, 5000);

  // An "in" plan needs a person and shows up as money owed to me.
  assert.equal((await agent.post('/api/plans').send({ name: 'bike loan', direction: 'in', monthly: 1000, totalInstallments: 4, atYm: '2026-10' })).status, 400);
  const inPlan = await agent.post('/api/plans').send({ name: 'bike loan', direction: 'in', personId: mohan.id, monthly: 1000, totalInstallments: 4, atYm: '2026-10' });
  const recv = (await agent.get('/api/months/2026-10')).body.receivables.find((r) => r.planId === inPlan.body.id);
  assert.deepEqual([recv.name, recv.amount, recv.status], ['Vinod · bike loan', 1000, 'pending']);

  // Removing: unpaid rows go, the paid October bill stays as a plain bill.
  assert.equal((await agent.delete(`/api/plans/${add.body.id}?at=2026-10`)).status, 200);
  const octBills = (await agent.get('/api/months/2026-10')).body.bills;
  const kept = octBills.find((b) => b.name === 'Sister · college fees');
  assert.deepEqual([kept.planId, kept.status], [null, 'paid']);
  assert.equal((await agent.delete(`/api/plans/${inPlan.body.id}?at=2026-10`)).status, 200);
  assert.ok(!(await agent.get('/api/months/2026-10')).body.receivables.some((r) => r.name === 'Vinod · bike loan'));
});

test('rolling over adds plans that start in the new month', async () => {
  await agent.post('/api/plans').send({ name: 'Insurance', direction: 'out', category: 'inv', monthly: 2500, totalInstallments: 12, startYm: '2027-01', atYm: '2026-10' });
  const jan = await agent.post('/api/months/2027-01').send({ mode: 'rollover' });
  assert.equal(jan.status, 201);
  const ins = jan.body.month.bills.find((b) => b.name === 'Insurance');
  assert.deepEqual([ins.amount, ins.category, ins.inst], [2500, 'inv', { n: 1, total: 12, ongoing: false }]);
});

test('each account only sees its own data', async () => {
  const other = { identifier: 'friend@example.com', password: 'friend-password-1' };
  await User.create({ email: other.identifier, passwordHash: await bcrypt.hash(other.password, 4) });
  const friend = request.agent(app);
  assert.equal((await friend.post('/api/auth/login').send(other)).status, 200);

  // A new account starts empty, even for months the first account has.
  assert.equal((await friend.get('/api/months/2026-10')).body.exists, false);
  assert.deepEqual((await friend.get('/api/cards')).body, []);
  assert.deepEqual((await friend.get('/api/people')).body, []);

  // It can set up the same month without clashing, and the first account doesn't see it.
  assert.equal((await friend.post('/api/months/2026-10').send({ mode: 'blank' })).status, 201);
  assert.equal((await friend.patch('/api/months/2026-10').send({ budget: 12345 })).status, 200);
  assert.notEqual((await agent.get('/api/months/2026-10')).body.budget, 12345);

  // Ids from another account are "not found", never readable or changeable.
  const myBill = (await agent.get('/api/months/2026-10')).body.bills[0];
  assert.equal((await friend.patch(`/api/bills/${myBill.id}`).send({ status: 'paid' })).status, 404);
  assert.equal((await friend.delete(`/api/bills/${myBill.id}`)).status, 404);
  assert.equal((await agent.get('/api/months/2026-10')).body.bills[0].status, myBill.status);
});

test('look & feel is saved per account', async () => {
  assert.deepEqual((await agent.get('/api/auth/me')).body.prefs, { theme: null, accent: null, lang: null, sidebar: null, sidebarPinned: null, aiName: null, calculator: null, dailyInBudget: null, suddenInBudget: null, dailyLimit: null, navOrder: null, navHidden: [] });
  assert.equal((await agent.patch('/api/auth/prefs').send({ theme: 'purple' })).status, 400);
  assert.equal((await agent.patch('/api/auth/prefs').send({ accent: 'red' })).status, 400);
  const res = await agent.patch('/api/auth/prefs').send({ theme: 'dark', accent: '#10b981' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.prefs, { theme: 'dark', accent: '#10B981', lang: null, sidebar: null, sidebarPinned: null, aiName: null, calculator: null, dailyInBudget: null, suddenInBudget: null, dailyLimit: null, navOrder: null, navHidden: [] });
  // Changing one leaves the other as it was.
  assert.deepEqual((await agent.patch('/api/auth/prefs').send({ theme: 'light' })).body.prefs, { theme: 'light', accent: '#10B981', lang: null, sidebar: null, sidebarPinned: null, aiName: null, calculator: null, dailyInBudget: null, suddenInBudget: null, dailyLimit: null, navOrder: null, navHidden: [] });
  // Home language: Tamil / Telugu / Hindi or none.
  assert.equal((await agent.patch('/api/auth/prefs').send({ lang: 'fr' })).status, 400);
  assert.equal((await agent.patch('/api/auth/prefs').send({ lang: 'ta' })).body.prefs.lang, 'ta');
  assert.equal((await agent.patch('/api/auth/prefs').send({ lang: null })).body.prefs.lang, null);
  // A fresh sign-in (another device) gets them back; another account has its own.
  const other = request.agent(app);
  await other.post('/api/auth/login').send(LOGIN);
  assert.deepEqual((await other.get('/api/auth/me')).body.prefs, { theme: 'light', accent: '#10B981', lang: null, sidebar: null, sidebarPinned: null, aiName: null, calculator: null, dailyInBudget: null, suddenInBudget: null, dailyLimit: null, navOrder: null, navHidden: [] });
  const friend = request.agent(app);
  await friend.post('/api/auth/login').send({ identifier: 'friend@example.com', password: 'friend-password-1' });
  assert.deepEqual((await friend.get('/api/auth/me')).body.prefs, { theme: null, accent: null, lang: null, sidebar: null, sidebarPinned: null, aiName: null, calculator: null, dailyInBudget: null, suddenInBudget: null, dailyLimit: null, navOrder: null, navHidden: [] });
});

test('web sidebar style and pin are saved per account', async () => {
  assert.equal((await agent.patch('/api/auth/prefs').send({ sidebar: 'floating' })).status, 400);
  assert.equal((await agent.patch('/api/auth/prefs').send({ sidebarPinned: 'yes' })).status, 400);
  const prefs = (await agent.patch('/api/auth/prefs').send({ sidebar: 'pin', sidebarPinned: false })).body.prefs;
  assert.deepEqual([prefs.sidebar, prefs.sidebarPinned, prefs.accent], ['pin', false, '#10B981']); // the rest is kept
  assert.equal((await agent.get('/api/auth/me')).body.prefs.sidebarPinned, false);
  // The menu: order and hidden sections are kept; bad lists are refused; null goes back to the default.
  const order = ['daily', 'pay', 'people', 'cards', 'installments', 'sudden', 'year'];
  const menu = (await agent.patch('/api/auth/prefs').send({ navOrder: order, navHidden: ['cards'] })).body.prefs;
  assert.deepEqual([menu.navOrder, menu.navHidden], [order, ['cards']]);
  assert.equal((await agent.patch('/api/auth/prefs').send({ navOrder: ['pay', 'pay'] })).status, 400);
  assert.equal((await agent.patch('/api/auth/prefs').send({ navHidden: ['admin'] })).status, 400);
  const back = (await agent.patch('/api/auth/prefs').send({ navOrder: null, navHidden: [] })).body.prefs;
  assert.deepEqual([back.navOrder, back.navHidden], [null, []]);
  // Daily limit: off by default, whole rupees when on, null switches it off again.
  assert.equal((await agent.patch('/api/auth/prefs').send({ dailyLimit: 300 })).body.prefs.dailyLimit, 300);
  assert.equal((await agent.patch('/api/auth/prefs').send({ dailyLimit: 0 })).status, 400);
  assert.equal((await agent.patch('/api/auth/prefs').send({ dailyLimit: 12.5 })).status, 400);
  assert.equal((await agent.patch('/api/auth/prefs').send({ dailyLimit: null })).body.prefs.dailyLimit, null);
  assert.equal((await agent.patch('/api/auth/prefs').send({ calculator: 'off' })).status, 400);
  assert.equal((await agent.patch('/api/auth/prefs').send({ calculator: false })).body.prefs.calculator, false);
  assert.equal((await agent.patch('/api/auth/prefs').send({ sidebar: 'classic' })).body.prefs.sidebar, 'classic');
});

test('each person can rename the AI (default Kanakku)', async () => {
  assert.equal((await agent.get('/api/auth/me')).body.prefs.aiName, null); // null = Kanakku
  assert.equal((await agent.patch('/api/auth/prefs').send({ aiName: 'x'.repeat(25) })).status, 400);
  assert.equal((await agent.patch('/api/auth/prefs').send({ aiName: '<b>Hi</b>' })).status, 400);
  assert.equal((await agent.patch('/api/auth/prefs').send({ aiName: '  Mitra   ji ' })).body.prefs.aiName, 'Mitra ji');
  assert.equal((await agent.patch('/api/auth/prefs').send({ aiName: 'கணக்கு' })).body.prefs.aiName, 'கணக்கு');
  assert.equal((await agent.patch('/api/auth/prefs').send({ aiName: '' })).body.prefs.aiName, null); // back to the default
});

test('change password: needs the current one, then the new one works', async () => {
  assert.equal((await agent.post('/api/auth/password').send({ current: 'wrong-password', next: 'new-password-1' })).status, 400);
  assert.equal((await agent.post('/api/auth/password').send({ current: LOGIN.password, next: 'short' })).status, 400);
  assert.equal((await agent.post('/api/auth/password').send({ current: LOGIN.password, next: 'new-password-1' })).status, 200);
  assert.equal((await request(app).post('/api/auth/login').send(LOGIN)).status, 401);
  assert.equal((await request(app).post('/api/auth/login').send({ ...LOGIN, password: 'new-password-1' })).status, 200);
});

test('admin: only the admin manages logins, and never sees money data', async () => {
  // Not an admin yet → refused.
  assert.equal((await agent.get('/api/admin/users')).status, 403);
  const { ensureAdmin } = await import('../src/services/ownerMigration.js');
  assert.equal(await ensureAdmin(), LOGIN.identifier); // the first account becomes the admin
  assert.equal(await ensureAdmin(), null); // …only once
  assert.equal((await agent.get('/api/auth/me')).body.isAdmin, true);

  const { users: list, maxUsers } = (await agent.get('/api/admin/users')).body;
  assert.equal(maxUsers, 25);
  assert.ok(list.length >= 2);
  assert.ok(list.every((u) => !('passwordHash' in u) && !('budget' in u)));

  // Add a friend: needs a valid login and an 8+ character password; no duplicates.
  assert.equal((await agent.post('/api/admin/users').send({ email: 'bad', password: 'long-enough-1' })).status, 400);
  assert.equal((await agent.post('/api/admin/users').send({ email: 'pal@example.com', password: 'short' })).status, 400);
  const add = await agent.post('/api/admin/users').send({ email: 'Pal@Example.com', phone: '+91 91234 56789', password: 'temp-pass-1' });
  assert.equal(add.status, 201);
  assert.deepEqual([add.body.email, add.body.phone, add.body.isAdmin], ['pal@example.com', '9123456789', false]);
  assert.equal((await agent.post('/api/admin/users').send({ email: 'pal@example.com', password: 'temp-pass-1' })).status, 409);
  assert.equal((await request(app).post('/api/auth/login').send({ identifier: '9123456789', password: 'temp-pass-1' })).status, 200);

  // Reset their password.
  assert.equal((await agent.post(`/api/admin/users/${add.body.id}/password`).send({ password: 'reset-pass-1' })).status, 200);
  assert.equal((await request(app).post('/api/auth/login').send({ identifier: 'pal@example.com', password: 'temp-pass-1' })).status, 401);
  const pal = request.agent(app);
  assert.equal((await pal.post('/api/auth/login').send({ identifier: 'pal@example.com', password: 'reset-pass-1' })).status, 200);

  // The new friend is not an admin.
  assert.equal((await pal.get('/api/admin/users')).status, 403);
  assert.equal((await pal.post(`/api/admin/users/${add.body.id}/password`).send({ password: 'hijack-pass-1' })).status, 403);

  // AI is off for a new friend (it simply isn't there) until the admin switches it on; the admin always has it.
  assert.equal(add.body.aiAllowed, false);
  assert.equal((await pal.get('/api/auth/me')).body.aiAllowed, false);
  assert.equal((await pal.get('/api/ai/status')).status, 404);
  assert.equal((await pal.post('/api/ai/summary/2026-10')).status, 404);
  assert.equal((await agent.get('/api/ai/status')).status, 200);
  assert.equal((await pal.patch(`/api/admin/users/${add.body.id}/ai`).send({ allowed: true })).status, 403);
  assert.equal((await agent.patch(`/api/admin/users/${add.body.id}/ai`).send({ allowed: 'yes' })).status, 400);
  const on = await agent.patch(`/api/admin/users/${add.body.id}/ai`).send({ allowed: true });
  assert.equal(on.body.aiAllowed, true);
  assert.equal((await pal.get('/api/auth/me')).body.aiAllowed, true);
  assert.equal((await pal.get('/api/ai/status')).status, 200);
  const adminId = list.find((u) => u.isAdmin).id;
  assert.equal((await agent.patch(`/api/admin/users/${adminId}/ai`).send({ allowed: false })).status, 400);
  await agent.patch(`/api/admin/users/${add.body.id}/ai`).send({ allowed: false });
  assert.equal((await pal.get('/api/ai/status')).status, 404);

  // No more than MAX_USERS logins in total.
  const saved = config.maxUsers;
  try {
    config.maxUsers = (await User.countDocuments());
    const full = await agent.post('/api/admin/users').send({ email: 'one-too-many@example.com', password: 'temp-pass-1' });
    assert.equal(full.status, 409);
    assert.match(full.body.error, /most allowed/);
  } finally {
    config.maxUsers = saved;
  }

  // Delete a login: only the admin, never the admin's own; the person can't sign in and their data is gone.
  assert.equal((await pal.post('/api/people').send({ name: 'Pal friend' })).status, 201);
  const { Person } = await import('../src/models/index.js');
  const palPeople = () => Person.collection.countDocuments({ owner: new mongoose.Types.ObjectId(add.body.id) });
  assert.equal(await palPeople(), 1);
  assert.equal((await pal.delete(`/api/admin/users/${add.body.id}`)).status, 403);
  assert.equal((await agent.delete(`/api/admin/users/${adminId}`)).status, 400);
  assert.equal((await agent.delete(`/api/admin/users/${add.body.id}`)).status, 200);
  assert.equal(await palPeople(), 0);
  assert.equal((await pal.get('/api/people')).status, 401); // their open session stops working
  assert.equal((await request(app).post('/api/auth/login').send({ identifier: 'pal@example.com', password: 'reset-pass-1' })).status, 401);
  assert.ok(!(await agent.get('/api/admin/users')).body.users.some((u) => u.id === add.body.id));
  assert.equal((await agent.delete(`/api/admin/users/${add.body.id}`)).status, 404);
  assert.ok((await agent.get('/api/people')).body.length > 0); // the admin's own data is untouched
});

test('yearly bank/cash EMI for a friend, and "I owe them" rows in Need to pay', async () => {
  const balaji = (await agent.get('/api/people')).body.find((p) => p.name === 'Kiran');
  // Acceptance check 3: Sep 2024 → Sep 2034, ₹12,000 a year, paid from the bank.
  const add = await agent.post('/api/emis').send({ cardId: null, item: 'Insurance', forWho: 'friend', personId: balaji.id, monthly: 12000, freq: 'yearly', totalMonths: 11, startYm: '2024-09' });
  assert.equal(add.status, 201);
  assert.deepEqual([add.body.cardId, add.body.freq], [null, 'yearly']);
  assert.ok(!(await agent.get('/api/months/2026-10')).body.bills.some((b) => b.emiId === add.body.id), 'not due in Oct 2026');

  // In a month it's due, its row can be marked paid (stored on the month, per plan).
  await agent.post('/api/months/2027-09').send({ mode: 'blank' });
  const row = async () => (await agent.get('/api/months/2027-09')).body.bills.find((b) => b.emiId === add.body.id);
  assert.deepEqual([(await row()).inst.n, (await row()).status], [4, 'unpaid']);
  assert.equal((await agent.patch(`/api/months/2027-09/emis/${add.body.id}`).send({ paid: 'paid' })).status, 200);
  assert.equal((await row()).status, 'paid');

  // Acceptance check 2: "I owe Vinod ₹450" shows under Money I owe; ticking it marks the People entry paid back.
  const mohan = (await agent.get('/api/people')).body.find((p) => p.name === 'Vinod');
  const before = (await agent.get('/api/months/2026-10')).body.totals;
  const owe = await agent.post('/api/months/2026-10/people-entries').send({ direction: 'out', personId: mohan.id, name: 'Vinod', amount: 450 });
  assert.equal(owe.status, 201);
  const oct = (await agent.get('/api/months/2026-10')).body;
  const oweRow = oct.bills.find((b) => b.kind === 'owe' && b.entryId === owe.body.id);
  assert.deepEqual([oweRow.category, oweRow.amount, oweRow.status], ['owe', 450, 'unpaid']);
  assert.equal(oct.totals.toPay - before.toPay, 450);
  assert.equal(oct.totals.balance - before.balance, -450);
  await agent.patch(`/api/people-entries/${owe.body.id}`).send({ status: 'done' });
  const after = (await agent.get('/api/months/2026-10')).body;
  assert.equal(after.bills.find((b) => b.entryId === owe.body.id).status, 'paid');
  assert.equal(after.payables.find((r) => r.id === owe.body.id).status, 'done');
  await agent.delete(`/api/people-entries/${owe.body.id}`);
  await agent.delete(`/api/emis/${add.body.id}`);
});

test('a new card is in every month from the viewed one on, and in new blank months', async () => {
  const add = await agent.post('/api/cards').send({ name: 'Test Ongoing Card', last4: '4321', network: 'Visa', addToYm: '2026-09' });
  assert.equal(add.status, 201);
  const hasCard = async (ym) => (await agent.get(`/api/months/${ym}`)).body.bills.some((b) => b.cardId === add.body.id);
  assert.deepEqual([await hasCard('2026-08'), await hasCard('2026-09'), await hasCard('2026-10'), await hasCard('2027-09')], [false, true, true, true]);
  await agent.post('/api/months/2028-01').send({ mode: 'blank' });
  assert.ok(await hasCard('2028-01'));

  // A card missing from a later month (added before this rule) is filled in on start – never earlier months.
  const { BillItem } = await import('../src/models/index.js');
  const { fillCardBills } = await import('../src/services/ownerMigration.js');
  await BillItem.collection.deleteOne({ card: new mongoose.Types.ObjectId(add.body.id), ym: '2026-10' });
  assert.equal(await hasCard('2026-10'), false);
  assert.ok((await fillCardBills()) >= 1);
  assert.deepEqual([await hasCard('2026-08'), await hasCard('2026-10')], [false, true]);
  assert.equal(await fillCardBills(), 0); // nothing left to do
  await agent.patch(`/api/cards/${add.body.id}`).send({ closed: true });
});

test('EMIs and plans can be ongoing, with no end date', async () => {
  const emi = await agent.post('/api/emis').send({ cardId: null, item: 'House rent', monthly: 15000, ongoing: true, startYm: '2026-10' });
  assert.equal(emi.status, 201);
  assert.deepEqual([emi.body.totalMonths, emi.body.ongoing], [null, true]);
  const plan = await agent.post('/api/plans').send({ name: 'Mom support', direction: 'out', monthly: 5000, ongoing: true, atYm: '2026-10' });
  assert.equal(plan.status, 201);
  assert.match(plan.body.source, /ongoing/);

  // Years later it's still there, counting up, never "X of Y".
  const later = (await agent.get('/api/months/2028-01')).body;
  const rent = later.bills.find((b) => b.emiId === emi.body.id);
  assert.deepEqual([rent.inst.n, rent.inst.total, rent.inst.ongoing], [16, null, true]);
  assert.match(rent.note, /ongoing/);
  const mom = later.bills.find((b) => b.planId === plan.body.id);
  assert.deepEqual([mom.amount, mom.inst.n, mom.inst.ongoing], [5000, 16, true]);

  // The Installments list keeps them (last, with no closing month).
  const list = (await agent.get('/api/installments?at=2026-10')).body;
  const rows = list.filter((r) => r.ongoing);
  assert.deepEqual(rows.map((r) => [r.endYm, r.monthsLeft]), [[null, null], [null, null]]);
  assert.ok(list.at(-1).ongoing);

  await agent.delete(`/api/emis/${emi.body.id}`);
  await agent.delete(`/api/plans/${plan.body.id}?at=2026-10`);
});

test('daily spends: today and earlier days, taken off the balance unless switched off', async () => {
  const { todayInIndia, addMonths } = await import('../src/lib/ym.js');
  const today = todayInIndia();
  const ym = today.slice(0, 7);
  const before = (await agent.get(`/api/months/${ym}`)).body.totals;

  const put = await agent.put(`/api/daily/${today}`).send({
    teaMorning: 15, breakfast: '60', lunch: 120, snacks: 0, teaEvening: 15, dinner: '₹150',
    others: [{ name: 'Auto', amount: 40 }, { name: 'Water bottle', amount: 20 }, { name: '', amount: '' }],
  });
  assert.equal(put.status, 200);
  assert.equal(put.body.total, 420);
  assert.equal(put.body.others.length, 2); // the empty row isn't kept

  const month = (await agent.get(`/api/daily?ym=${ym}`)).body;
  assert.deepEqual([month.today, month.monthTotal, month.days.at(-1).date], [today, 420, today]);

  // A forgotten earlier day can be filled in; future and made-up days can't; bad amounts are refused.
  const d = new Date(`${today}T12:00:00Z`);
  const shift = (n) => new Date(d.getTime() + n * 86400000).toISOString().slice(0, 10);
  const past = shift(-1);
  assert.equal((await agent.put(`/api/daily/${past}`).send({ lunch: 100 })).body.total, 100);
  assert.equal((await agent.get(`/api/daily?ym=${past.slice(0, 7)}`)).body.days.find((x) => x.date === past).lunch, 100);
  assert.equal((await agent.put(`/api/daily/${past}`).send({})).body.total, 0); // cleared again
  assert.equal((await agent.put(`/api/daily/${shift(1)}`).send({ lunch: 100 })).status, 400);
  assert.equal((await agent.put('/api/daily/2026-02-30').send({ lunch: 100 })).status, 400);
  assert.equal((await agent.put(`/api/daily/${today}`).send({ lunch: -5 })).status, 400);
  assert.equal((await agent.get(`/api/daily?ym=${addMonths(ym, 1)}`)).body.days.length, 0);

  // On by default: the month's daily spends come off the balance (bills don't change).
  const on = (await agent.get(`/api/months/${ym}`)).body.totals;
  assert.equal(on.daily, 420);
  assert.equal(on.dailyInBudget, true);
  assert.equal(on.balance, before.balance - 420);
  assert.equal(on.ownPay, before.ownPay);
  // Switched off in Profile: only for tracking again.
  assert.equal((await agent.patch('/api/auth/prefs').send({ dailyInBudget: 'no' })).status, 400);
  assert.equal((await agent.patch('/api/auth/prefs').send({ dailyInBudget: false })).body.prefs.dailyInBudget, false);
  const off = (await agent.get(`/api/months/${ym}`)).body.totals;
  assert.deepEqual([off.daily, off.dailyInBudget, off.balance], [420, false, before.balance]);
  await agent.patch('/api/auth/prefs').send({ dailyInBudget: true });

  // Clearing everything removes the day.
  assert.equal((await agent.put(`/api/daily/${today}`).send({})).body.total, 0);
  assert.equal((await agent.get(`/api/daily?ym=${ym}`)).body.days.length, 0);
});

test('money between people can be settled in parts, and only what is left carries over', async () => {
  const ym = '2026-10';
  const totals = async () => (await agent.get(`/api/months/${ym}`)).body;
  const before = (await totals()).totals;
  const lent = await agent.post(`/api/months/${ym}/people-entries`).send({ direction: 'in', name: 'Test friend · loan', amount: 10000 });
  const id = lent.body.id;

  // ₹6,000 back: ₹4,000 still to come, and the entry stays pending.
  const part = await agent.post(`/api/people-entries/${id}/parts`).send({ amount: 6000 });
  assert.equal(part.status, 201);
  assert.match(part.body.message, /₹4,000 left/);
  let m = await totals();
  let row = m.receivables.find((r) => r.id === id);
  assert.deepEqual([row.status, row.paid, row.left, row.parts.length], ['pending', 6000, 4000, 1]);
  assert.equal(m.totals.recvPending, before.recvPending + 4000);
  assert.equal(m.totals.recvDone, before.recvDone + 6000);

  // More than what's left, ₹0, or a future date is refused; the amount can't drop below what came in.
  assert.equal((await agent.post(`/api/people-entries/${id}/parts`).send({ amount: 4001 })).status, 400);
  assert.equal((await agent.post(`/api/people-entries/${id}/parts`).send({ amount: 0 })).status, 400);
  assert.equal((await agent.post(`/api/people-entries/${id}/parts`).send({ amount: 100, date: '2999-01-01' })).status, 400);
  assert.equal((await agent.patch(`/api/people-entries/${id}`).send({ amount: 5000 })).status, 400);

  // A part entered by mistake can be removed.
  await agent.post(`/api/people-entries/${id}/parts`).send({ amount: 1000 });
  const extra = (await totals()).receivables.find((r) => r.id === id).parts.at(-1);
  assert.equal((await agent.delete(`/api/people-entries/${id}/parts/${extra.id}`)).status, 200);
  assert.equal((await totals()).receivables.find((r) => r.id === id).left, 4000);

  // I owe someone ₹3,000 and pay ₹1,000 back: Need to pay counts ₹1,000 as paid, the row stays unpaid.
  const owe = await agent.post(`/api/months/${ym}/people-entries`).send({ direction: 'out', name: 'Test lender · advance', amount: 3000 });
  const mid = (await totals()).totals;
  await agent.post(`/api/people-entries/${owe.body.id}/parts`).send({ amount: 1000 });
  m = await totals();
  const oweRow = m.bills.find((b) => b.entryId === owe.body.id);
  assert.deepEqual([oweRow.status, oweRow.paidPart], ['unpaid', 1000]);
  assert.equal(m.totals.paid, mid.paid + 1000);
  assert.equal(m.totals.payPending, mid.payPending - 1000);

  // The last ₹4,000 settles the loan by itself.
  await agent.post(`/api/people-entries/${id}/parts`).send({ amount: 4000 });
  row = (await totals()).receivables.find((r) => r.id === id);
  assert.deepEqual([row.status, row.paid, row.left], ['done', 10000, 0]);

  // Tidy up October so other tests see it as before.
  await agent.delete(`/api/people-entries/${owe.body.id}`);
  await agent.delete(`/api/people-entries/${id}`);

  // Rolling over carries only what's still to pay back (₹2,000 of ₹3,000) – in months no other test uses.
  await agent.post('/api/months/2027-02').send({ mode: 'blank' });
  const owed = await agent.post('/api/months/2027-02/people-entries').send({ direction: 'out', name: 'Test lender · advance', amount: 3000 });
  await agent.post(`/api/people-entries/${owed.body.id}/parts`).send({ amount: 1000 });
  assert.equal((await agent.post('/api/months/2027-03').send({ mode: 'rollover', carryIds: [owed.body.id] })).status, 201);
  const copy = (await agent.get('/api/months/2027-03')).body.payables.find((r) => r.name === 'Test lender · advance');
  assert.equal(copy.amount, 2000);
  assert.match(copy.note, /₹1,000 of ₹3,000 already settled/);
});

test('bought for a friend on my card: one-time and EMI, with charges paid by them or by me', async () => {
  const card = (await agent.get('/api/cards')).body.find((c) => c.name === 'Amazon Pay ICICI');
  const ym = '2026-10';
  const get = async (m = ym) => (await agent.get(`/api/months/${m}`)).body;
  const before = await get();
  const cardBefore = before.cards.find((c) => c.id === card.id);

  // One-time ₹20,000 phone + ₹400 charges the friend pays: card bill +₹20,400, friend owes ₹20,400.
  const once = await agent.post('/api/friend-purchases').send({
    newPersonName: 'Test buyer', item: 'Phone', cardId: card.id, price: 20000, fee: 400, chargesBy: 'friend', date: '2026-10-05', type: 'once',
  });
  assert.equal(once.status, 201);
  let m = await get();
  const owes = m.receivables.find((r) => r.name === 'Test buyer · Phone');
  assert.equal(owes.amount, 20400);
  assert.equal(m.cards.find((c) => c.id === card.id).spends, cardBefore.spends + 20400);
  assert.equal(m.totals.balanceInclPeople - m.totals.balance, before.totals.balanceInclPeople - before.totals.balance + 20400);
  // Removing the "owes me" entry takes the card purchase with it.
  await agent.delete(`/api/people-entries/${owes.id}`);
  m = await get();
  assert.equal(m.cards.find((c) => c.id === card.id).spends, cardBefore.spends);

  // Refused: no card, a future date, an EMI that adds up to less than the price.
  assert.equal((await agent.post('/api/friend-purchases').send({ newPersonName: 'X', item: 'TV', price: 100, date: '2026-10-05' })).status, 400);
  assert.equal((await agent.post('/api/friend-purchases').send({ newPersonName: 'X', item: 'TV', cardId: card.id, price: 100, date: '2999-01-01' })).status, 400);
  assert.equal((await agent.post('/api/friend-purchases').send({
    newPersonName: 'X', item: 'TV', cardId: card.id, price: 12000, date: '2026-10-05', type: 'emi', monthly: 900, months: 12,
  })).status, 400);

  // EMI: ₹30,000 laptop, 6 × ₹5,300 on the card + ₹600 fee, and I absorb the charges:
  // the card bill has ₹5,300 a month, the friend repays ₹5,000 – the ₹300 interest is my own spending.
  const emiBuy = await agent.post('/api/friend-purchases').send({
    newPersonName: 'Test buyer', item: 'Laptop', cardId: card.id, price: 30000, fee: 600, chargesBy: 'me',
    date: '2026-10-08', type: 'emi', monthly: 5300, months: 6, startYm: '2026-10',
  });
  assert.equal(emiBuy.status, 201);
  m = await get();
  const view = m.cards.find((c) => c.id === card.id);
  assert.equal(view.friendEmis - cardBefore.friendEmis, 5300);
  assert.equal(view.spends - cardBefore.spends, 600); // the fee lands on the first bill
  const repay = m.receivables.find((r) => r.name === 'Test buyer · Laptop EMI');
  assert.deepEqual([repay.amount, repay.inst.n, repay.inst.total], [5000, 1, 6]);
  assert.equal(m.totals.friendEmi - before.totals.friendEmi, 5000);
  assert.equal(m.receivables.some((r) => r.name.includes('EMI fee')), false); // I absorb the fee too

  // Removing the EMI takes its fee off the card.
  const emi = (await agent.get('/api/emis')).body.find((e) => e.item === 'Laptop');
  assert.deepEqual([emi.price, emi.fee, emi.chargesBy], [30000, 600, 'me']);
  await agent.delete(`/api/emis/${emi.id}`);
  m = await get();
  assert.equal(m.cards.find((c) => c.id === card.id).spends, cardBefore.spends);

  // Friend pays the charges: they repay the full ₹5,300 and owe the ₹600 fee.
  await agent.post('/api/friend-purchases').send({
    newPersonName: 'Test buyer', item: 'Tablet', cardId: card.id, price: 30000, fee: 600, chargesBy: 'friend',
    date: '2026-10-08', type: 'emi', monthly: 5300, months: 6,
  });
  m = await get();
  assert.equal(m.receivables.find((r) => r.name === 'Test buyer · Tablet EMI').amount, 5300);
  assert.equal(m.receivables.find((r) => r.name === 'Test buyer · Tablet EMI fee').amount, 600);
  const tablet = (await agent.get('/api/emis')).body.find((e) => e.item === 'Tablet');
  await agent.delete(`/api/emis/${tablet.id}`);
  m = await get();
  assert.equal(m.receivables.some((r) => r.name.startsWith('Test buyer')), false);
  assert.equal(m.cards.find((c) => c.id === card.id).spends, cardBefore.spends);
  const person = (await agent.get('/api/people')).body.find((p) => p.name === 'Test buyer');
  await agent.delete(`/api/people/${person.id}`);
});

test('a plan amount changed for one month stays in that month; bills can be paid in parts with notes', async () => {
  // Dad: ₹10,000 every month from September; October, November and December have their own rows.
  await agent.post('/api/months/2026-12').send({ mode: 'rollover' }); // (already set up by an earlier test – fine)
  const plan = (await agent.post('/api/plans').send({ name: 'Test dad', direction: 'out', category: 'fam', monthly: 10000, ongoing: true, alreadyPaid: 1, atYm: '2026-10' })).body;
  const row = async (ym) => (await agent.get(`/api/months/${ym}`)).body.bills.find((b) => b.planId === plan.id);
  assert.deepEqual([(await row('2026-10')).amount, (await row('2026-11')).amount, (await row('2026-12')).amount], [10000, 10000, 10000]);

  // Editing November's amount from the Installments page changes November only.
  const nov = await agent.patch(`/api/plans/${plan.id}`).send({ monthly: 6402, atYm: '2026-11' });
  assert.match(nov.body.message, /for November 2026 only \(usually ₹10,000\)/);
  assert.deepEqual([(await row('2026-10')).amount, (await row('2026-11')).amount, (await row('2026-12')).amount], [10000, 6402, 10000]);
  assert.equal((await agent.get('/api/plans')).body.find((p) => p.id === plan.id).monthly, 10000);
  // The Installments list shows each month's own amount, and the usual one.
  const inst = async (ym) => (await agent.get(`/api/installments?at=${ym}`)).body.find((i) => i.id === plan.id);
  assert.deepEqual([(await inst('2026-11')).thisMonth, (await inst('2026-11')).monthly, (await inst('2026-10')).thisMonth], [6402, 10000, 10000]);
  assert.deepEqual([(await inst('2026-11')).pays, (await inst('2026-11')).receives], [true, false]);

  // Back to ₹10,000, then November is paid in two parts with notes – fully paid once they add up.
  await agent.patch(`/api/plans/${plan.id}`).send({ monthly: 10000, atYm: '2026-11' });
  const bill = await row('2026-11');
  const cash = await agent.post(`/api/bills/${bill.id}/parts`).send({ amount: 6402, note: 'Cash' });
  assert.equal(cash.status, 201);
  assert.match(cash.body.message, /₹3,598 left/);
  assert.equal((await agent.post(`/api/bills/${bill.id}/parts`).send({ amount: 5000, note: 'Too much' })).status, 400);
  let b = await row('2026-11');
  assert.deepEqual([b.status, b.parts.length, b.parts[0].note], ['unpaid', 1, 'Cash']);
  const before = (await agent.get('/api/months/2026-11')).body.totals;
  await agent.post(`/api/bills/${bill.id}/parts`).send({ amount: 3598, note: 'Paid his EB bill' });
  b = await row('2026-11');
  assert.deepEqual([b.status, b.amount], ['paid', 10000]);
  assert.equal((await agent.get('/api/months/2026-11')).body.totals.paid, before.paid + 3598); // counted once, not twice
  // A wrong part can be removed – the bill is unpaid again with the rest still there.
  await agent.delete(`/api/bills/${bill.id}/parts/${b.parts[1].id}`);
  b = await row('2026-11');
  assert.deepEqual([b.status, b.parts.length], ['unpaid', 1]);

  // "This month and every month after" changes the plan's usual amount from that month on.
  await agent.patch(`/api/plans/${plan.id}`).send({ monthly: 12000, atYm: '2026-12', amountScope: 'future' });
  assert.equal((await agent.get('/api/plans')).body.find((p) => p.id === plan.id).monthly, 12000);
  assert.deepEqual([(await row('2026-10')).amount, (await row('2026-12')).amount], [10000, 12000]);
  await agent.delete(`/api/plans/${plan.id}?at=2026-09`);
});

test('logout clears the session', async () => {
  await agent.post('/api/auth/logout');
  assert.equal((await agent.get('/api/months/2026-10')).status, 401);
});
