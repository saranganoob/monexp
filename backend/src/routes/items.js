// Changing or removing a single bill, people entry or sudden spend.
import { Router } from 'express';
import { BillItem, Card, CardSpend, Month, PeopleEntry, SuddenSpend } from '../models/index.js';
import { withUndo } from '../services/undo.js';
import { CATEGORY_KEYS } from '../lib/categories.js';
import { badRequest, notFound } from '../lib/http.js';
import { toAmount, toText, toId, toEnum, toInt } from '../lib/validate.js';
import { ymLabel, todayInIndia } from '../lib/ym.js';
import { inr } from '../lib/format.js';

const router = Router();

async function findOr404(Model, id, what) {
  const doc = await Model.findById(toId(id, what)).lean();
  if (!doc) throw notFound(`${what} not found.`);
  return doc;
}

/** Paid / received so far on a bill or people entry that's settled in parts. */
const partsTotal = (doc) => (doc.parts || []).reduce((s, p) => s + (p.amount || 0), 0);

// ---- bills ----

router.patch('/bills/:id', async (req, res) => {
  const bill = await findOr404(BillItem, req.params.id, 'Bill');
  const b = req.body || {};
  const set = {};
  if (b.name !== undefined) set.name = toText(b.name, 'Name', { required: true });
  if (b.category !== undefined) set.category = toEnum(b.category, CATEGORY_KEYS, 'category');
  if (b.amount !== undefined) {
    if (bill.card) throw badRequest('A card bill is worked out from its spends and EMIs – edit it on the card instead.');
    set.amount = toAmount(b.amount, 'Amount');
    const soFar = partsTotal(bill);
    if (soFar && set.amount < soFar) throw badRequest(`${inr(soFar)} is already paid in parts – the amount can’t be less than that.`);
    if (soFar && bill.status === 'unpaid' && set.amount === soFar) set.status = 'paid';
  }
  if (b.dueDay !== undefined) set.dueDay = b.dueDay === null || b.dueDay === '' ? null : toInt(b.dueDay, 'Due day', { min: 1, max: 31 });
  if (b.note !== undefined) set.note = toText(b.note, 'Note', { max: 500 });
  if (b.status !== undefined) {
    set.status = toEnum(b.status, ['paid', 'unpaid', 'skipped'], 'status');
    if (set.status === 'skipped' && b.note === undefined) set.note = 'Cancelled for this month';
  }
  if (!Object.keys(set).length) throw badRequest('Nothing to change.');

  const name = set.name || bill.name;
  const message = set.status === 'paid' ? `${name} marked paid`
    : set.status === 'unpaid' ? (bill.status === 'skipped' ? `${name} resumed` : `${name} marked unpaid`)
      : set.status === 'skipped' ? `${name} skipped for this month`
        : `${name} updated`;
  res.json(await withUndo({ yms: [bill.ym] }, () => BillItem.updateOne({ _id: bill._id }, { $set: set }).then(() => ({})), message));
});

// POST /api/bills/:id/parts  { amount, note } – part of this month's bill paid, e.g. "Cash" ₹6,402.
// Once the parts add up to the amount the bill is marked paid. (Card bills are worked out from the card.)
router.post('/bills/:id/parts', async (req, res) => {
  const bill = await findOr404(BillItem, req.params.id, 'Bill');
  if (bill.card) throw badRequest('A card bill is worked out from its spends and EMIs – it can’t be split here.');
  if (bill.status !== 'unpaid') throw badRequest(`${bill.name} is already ${bill.status} for ${ymLabel(bill.ym)}.`);
  const amount = toAmount(req.body?.amount, 'Amount');
  if (!amount) throw badRequest('Enter the amount of this part, above ₹0.');
  const note = toText(req.body?.note, 'Note', { max: 80 });
  const left = bill.amount - partsTotal(bill);
  if (amount > left) throw badRequest(`Only ${inr(left)} is left on ${bill.name} this month.`);
  const settled = amount === left;
  res.status(201).json(await withUndo({ yms: [bill.ym] }, () => BillItem.updateOne(
    { _id: bill._id },
    { $push: { parts: { amount, note } }, ...(settled ? { $set: { status: 'paid' } } : {}) },
  ).then(() => ({})), settled
    ? `${bill.name}: last ${inr(amount)}${note ? ` (${note})` : ''} – ${inr(bill.amount)} fully paid`
    : `${bill.name}: ${inr(amount)}${note ? ` (${note})` : ''} paid · ${inr(left - amount)} left`));
});

// DELETE /api/bills/:id/parts/:partId – a part entered by mistake (the bill is unpaid again).
router.delete('/bills/:id/parts/:partId', async (req, res) => {
  const bill = await findOr404(BillItem, req.params.id, 'Bill');
  const partId = toId(req.params.partId, 'part');
  const part = (bill.parts || []).find((p) => String(p._id) === String(partId));
  if (!part) throw notFound('Part not found.');
  res.json(await withUndo({ yms: [bill.ym] }, () => BillItem.updateOne(
    { _id: bill._id }, { $pull: { parts: { _id: partId } }, $set: { status: 'unpaid' } },
  ).then(() => ({})), `${inr(part.amount)}${part.note ? ` (${part.note})` : ''} removed from ${bill.name}`));
});

router.delete('/bills/:id', async (req, res) => {
  const bill = await findOr404(BillItem, req.params.id, 'Bill');
  res.json(await withUndo({ yms: [bill.ym] }, () => BillItem.deleteOne({ _id: bill._id }).then(() => ({})),
    `${bill.name} removed from ${ymLabel(bill.ym)}`));
});

// ---- people entries ----

router.patch('/people-entries/:id', async (req, res) => {
  const entry = await findOr404(PeopleEntry, req.params.id, 'Entry');
  if (entry.status === 'moved') throw badRequest(`This was carried over to ${ymLabel(entry.movedTo)} – change it there.`);
  const b = req.body || {};
  const set = {};
  if (b.name !== undefined) set.name = toText(b.name, 'Who · what for', { required: true });
  if (b.amount !== undefined) {
    set.amount = toAmount(b.amount, 'Amount');
    if (!set.amount) throw badRequest('Enter an amount above ₹0 — or delete the entry if nothing is due.');
    const soFar = partsTotal(entry);
    if (set.amount < soFar) throw badRequest(`${inr(soFar)} has already ${entry.direction === 'in' ? 'come in' : 'been paid back'} – the amount can't be less than that.`);
    if (entry.status === 'pending' && soFar && set.amount === soFar) set.status = 'done'; // the parts now cover it all
  }
  if (b.status !== undefined) set.status = toEnum(b.status, ['pending', 'done'], 'status');
  if (!Object.keys(set).length) throw badRequest('Nothing to change.');

  const name = set.name || entry.name;
  const message = set.status === 'done' ? `${name} ${entry.direction === 'in' ? 'marked received' : 'marked paid back'}`
    : set.status === 'pending' ? `${name} set back to pending`
      : `${name} updated for ${ymLabel(entry.ym)}`;
  res.json(await withUndo({ yms: [entry.ym] }, () => PeopleEntry.updateOne({ _id: entry._id }, { $set: set }).then(() => ({})), message));
});

// POST /api/people-entries/:id/parts  { amount, date? } – part of the money came in / was paid back.
// Once the parts add up to the full amount, the entry is marked received / paid back.
router.post('/people-entries/:id/parts', async (req, res) => {
  const entry = await findOr404(PeopleEntry, req.params.id, 'Entry');
  if (entry.status === 'moved') throw badRequest(`This was carried over to ${ymLabel(entry.movedTo)} – record it there.`);
  if (entry.status === 'done') throw badRequest(`${entry.name} is already settled.`);
  const amount = toAmount(req.body?.amount, 'Amount');
  if (!amount) throw badRequest('Enter the amount that came in, above ₹0.');
  const left = entry.amount - partsTotal(entry);
  if (amount > left) throw badRequest(`Only ${inr(left)} is left on ${entry.name}.`);
  const date = req.body?.date ? String(req.body.date) : todayInIndia();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > todayInIndia()) throw badRequest('Pick today or an earlier date.');

  const settled = amount === left;
  const inbound = entry.direction === 'in';
  const message = settled
    ? `${entry.name}: last ${inr(amount)} ${inbound ? 'received' : 'paid back'} – all settled`
    : `${entry.name}: ${inr(amount)} ${inbound ? 'received' : 'paid back'} · ${inr(left - amount)} left`;
  res.status(201).json(await withUndo({ yms: [entry.ym] }, () => PeopleEntry.updateOne(
    { _id: entry._id },
    { $push: { parts: { amount, date } }, ...(settled ? { $set: { status: 'done' } } : {}) },
  ).then(() => ({})), message));
});

// DELETE /api/people-entries/:id/parts/:partId – a part entered by mistake.
router.delete('/people-entries/:id/parts/:partId', async (req, res) => {
  const entry = await findOr404(PeopleEntry, req.params.id, 'Entry');
  if (entry.status === 'moved') throw badRequest(`This was carried over to ${ymLabel(entry.movedTo)} – change it there.`);
  const partId = toId(req.params.partId, 'part');
  const part = (entry.parts || []).find((p) => String(p._id) === String(partId));
  if (!part) throw notFound('Part not found.');
  res.json(await withUndo({ yms: [entry.ym] }, () => PeopleEntry.updateOne(
    { _id: entry._id },
    { $pull: { parts: { _id: partId } }, $set: { status: 'pending' } }, // something is left again
  ).then(() => ({})), `${inr(part.amount)} removed from ${entry.name}`));
});

router.delete('/people-entries/:id', async (req, res) => {
  const entry = await findOr404(PeopleEntry, req.params.id, 'Entry');
  if (entry.status === 'moved') throw badRequest(`This was carried over to ${ymLabel(entry.movedTo)} – remove it there.`);
  const yms = entry.carriedFrom ? [entry.ym, entry.carriedFrom] : [entry.ym];
  // Bought for a friend: the purchase on my card goes too (it was only on the card for them).
  const spend = entry.cardSpend ? await CardSpend.findById(entry.cardSpend).lean() : null;
  if (spend && !yms.includes(spend.ym)) yms.push(spend.ym);
  res.json(await withUndo({ yms }, async () => {
    await PeopleEntry.deleteOne({ _id: entry._id });
    // Removing a carried-over copy puts the original back to pending in its month.
    if (entry.origin) await PeopleEntry.updateOne({ _id: entry.origin }, { status: 'pending', movedTo: null });
    if (spend) await removeSpend(spend);
    return {};
  }, `${entry.name} removed from ${ymLabel(entry.ym)}${entry.carriedFrom ? ` — back to pending in ${ymLabel(entry.carriedFrom)}` : ''}`
    + (spend ? ` – and its ${inr(spend.amount)} purchase from the card` : '')));
});

// ---- sudden spends ----

router.delete('/sudden/:id', async (req, res) => {
  const s = await findOr404(SuddenSpend, req.params.id, 'Sudden spend');
  res.json(await withUndo({ yms: [s.ym] }, () => SuddenSpend.deleteOne({ _id: s._id }).then(() => ({})), `${s.name} removed`));
});

// ---- itemised card spends ----

/** Removes a card purchase and takes its amount off that card's "my spends". */
async function removeSpend(s) {
  await CardSpend.deleteOne({ _id: s._id });
  const month = await Month.findOne({ ym: s.ym });
  if (month) {
    const key = String(s.card);
    month.cardSpends.set(key, Math.max(0, (month.cardSpends.get(key) || 0) - s.amount));
    await month.save();
  }
}

// Removing an item also takes its amount off the card's "my spends".
// A purchase bought for a friend takes their "they owe me" entry with it.
router.delete('/card-spends/:id', async (req, res) => {
  const s = await findOr404(CardSpend, req.params.id, 'Spend');
  const card = await Card.findById(s.card).lean();
  const entry = s.entry ? await PeopleEntry.findById(s.entry).lean() : null;
  const yms = entry && entry.ym !== s.ym ? [s.ym, entry.ym] : [s.ym];
  res.json(await withUndo({ yms }, async () => {
    await removeSpend(s);
    if (entry) await PeopleEntry.deleteOne({ _id: entry._id });
    return {};
  }, `${s.name} removed from ${card?.name ?? 'the card'}${entry ? ` – and “${entry.name}” from People` : ''}`));
});

export default router;
