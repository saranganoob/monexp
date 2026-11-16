import mongoose from 'mongoose';
import { Schema, ObjectId, amountField, ymField } from './common.js';
import { ownerPlugin } from './ownerPlugin.js';
import { CATEGORY_KEYS } from '../lib/categories.js';

// One row in a month's "Need to pay" list.
const billItemSchema = new Schema({
  ym: ymField({ required: true, index: true }),
  name: { type: String, required: true, trim: true },
  category: { type: String, enum: CATEGORY_KEYS, required: true },
  amount: amountField(), // ignored for card bills – those are calculated
  status: { type: String, enum: ['paid', 'unpaid', 'skipped'], default: 'unpaid' },
  dueDay: { type: Number, min: 1, max: 31, default: null },
  note: { type: String, default: '' },
  card: { type: ObjectId, ref: 'Card', default: null },
  plan: { type: ObjectId, ref: 'Plan', default: null },
  sortOrder: { type: Number, default: 0 },
  // Paid in parts, each with a note – e.g. "Cash" ₹6,402 + "Paid his EB bill" ₹3,598 for Dad's ₹10,000.
  // Once the parts add up to the amount the bill is paid.
  parts: { type: [new Schema({ amount: amountField(), note: { type: String, trim: true, maxlength: 80, default: '' } })], default: [] },
}, { timestamps: true });

billItemSchema.plugin(ownerPlugin);

export const BillItem = mongoose.model('BillItem', billItemSchema);
