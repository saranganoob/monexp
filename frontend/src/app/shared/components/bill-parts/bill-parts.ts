import { Component, computed, inject, input, signal } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { AppStore } from '../../../core/app-store';
import { Api } from '../../../core/api.service';
import { BillPart } from '../../../core/models';
import { inr, parseNum } from '../../../core/utils/format';
import { Busy } from '../../directives/busy';
import { InrPipe } from '../../pipes/inr.pipe';
import { Icon } from '../../ui/icon/icon';

/**
 * A month's bill paid in parts, each with a note – e.g. Dad's ₹10,000 as "Cash" ₹6,402 + "Paid his EB bill" ₹3,598.
 * Lists the parts (a wrong one can be removed) and adds new ones; the bill is paid once they add up.
 * The parts are only notes on this bill, so nothing is counted twice anywhere else.
 */
@Component({
  selector: 'app-bill-parts',
  imports: [ReactiveFormsModule, InrPipe, Icon, Busy],
  templateUrl: './bill-parts.html',
  styleUrl: './bill-parts.scss',
})
export class BillParts {
  protected store = inject(AppStore);
  private api = inject(Api);

  readonly billId = input.required<string>();
  readonly amount = input.required<number>();
  readonly parts = input<BillPart[]>([]);
  readonly status = input.required<string>();

  protected readonly paid = computed(() => this.parts().reduce((s, p) => s + p.amount, 0));
  protected readonly left = computed(() => (this.status() === 'paid' ? 0 : Math.max(0, this.amount() - this.paid())));
  protected readonly pct = computed(() => (this.amount() ? Math.min(100, Math.round((this.paid() / this.amount()) * 100)) : 0));
  protected readonly canAdd = computed(() => this.status() === 'unpaid' && this.left() > 0);
  protected readonly addKey = computed(() => `bill-part:${this.billId()}`);
  protected readonly error = signal('');
  protected readonly form = inject(NonNullableFormBuilder).group({ amount: [''], note: ['', Validators.maxLength(80)] });

  async add() {
    const amount = parseNum(this.form.controls.amount.value);
    if (!amount) return this.error.set('Enter the amount of this part.');
    if (amount > this.left()) return this.error.set(`Only ${inr(this.left())} is left.`);
    const err = await this.store.run(() => this.api.addBillPart(this.billId(), { amount, note: this.form.controls.note.value.trim() }),
      { quiet: true, key: this.addKey() });
    if (err) return this.error.set(err);
    this.error.set('');
    this.form.reset({ amount: '', note: '' });
  }

  remove(p: BillPart) {
    this.store.run(() => this.api.deleteBillPart(this.billId(), p.id), { key: `bill-part-del:${p.id}` });
  }
}
