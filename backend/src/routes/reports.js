import { Router } from 'express';
import { loadSetup, computeMonths } from '../services/monthService.js';
import { computeYear, listInstallments } from '../services/compute.js';
import { restoreUndo } from '../services/undo.js';
import { toInt, toYm, toId } from '../lib/validate.js';
import { currentYm } from '../lib/ym.js';
import { BillItem, Month, PeopleEntry } from '../models/index.js';
import * as N from '../services/normalize.js';

const router = Router();

// GET /api/years/2026 – budget vs spent per month + where the money went
router.get('/years/:year', async (req, res) => {
  const year = toInt(req.params.year, 'year', { min: 2000, max: 2100 });
  const yms = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);
  res.json(computeYear(year, await computeMonths(yms)));
});

// GET /api/installments?at=2026-10 – card EMIs and plans, closing soonest first
router.get('/installments', async (req, res) => {
  const ym = req.query.at ? toYm(req.query.at, 'at') : currentYm();
  // That month's own plan rows and EMI amounts – a month can differ from the usual amount.
  const [setup, bills, entries, month] = await Promise.all([
    loadSetup(),
    BillItem.find({ ym, plan: { $ne: null } }).lean(),
    PeopleEntry.find({ ym, plan: { $ne: null } }).lean(),
    Month.findOne({ ym }).lean(),
  ]);
  const planRows = new Map([...bills.map(N.normBill), ...entries.map(N.normEntry)].map((r) => [r.planId, r]));
  const emiAmounts = new Map((month?.emiOverrides || []).filter((o) => o.amount != null).map((o) => [String(o.emi), o.amount]));
  res.json(listInstallments({ ym, ...setup, month: { planRows, emiAmounts } }));
});

// POST /api/undo/:token – reverses the latest change
router.post('/undo/:token', async (req, res) => {
  res.json(await restoreUndo(toId(req.params.token, 'undo token')));
});

export default router;
