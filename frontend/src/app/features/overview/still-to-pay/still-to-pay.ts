import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AppStore } from '../../../core/app-store';
import { Bill, MonthData } from '../../../core/models';
import { dueInfo } from '../../../core/utils/format';
import { InrPipe } from '../../../shared/pipes/inr.pipe';
import { YmPipe } from '../../../shared/pipes/ym.pipe';
import { Busy } from '../../../shared/directives/busy';
import { SortToggle, saveSort, savedSort, sortRows } from '../../../shared/ui/sort-toggle/sort-toggle';

/** Unpaid bills (₹0 ones left out), sorted by name or amount, each with "Mark paid". */
const SORT_KEY = 'monexp.sort.stillToPay';

@Component({
  selector: 'app-still-to-pay',
  imports: [RouterLink, InrPipe, YmPipe, Busy, SortToggle],
  templateUrl: './still-to-pay.html',
  styleUrl: './still-to-pay.scss',
})
export class StillToPay {
  protected store = inject(AppStore);
  readonly month = input.required<MonthData>();

  /** Name or amount (biggest first by default) – remembered on this device. */
  protected readonly sort = signal(savedSort(SORT_KEY, { by: 'amount', dir: 'desc' }));

  protected readonly rows = computed(() => {
    const m = this.month();
    const unpaid = m.bills.filter((b) => b.status === 'unpaid' && b.amount > 0); // nothing to pay on a ₹0 bill
    return sortRows(unpaid, this.sort(), (b) => b.name, (b) => b.amount).map((b) => ({ b, due: dueInfo(b, m.ym) }));
  });

  constructor() {
    effect(() => saveSort(SORT_KEY, this.sort()));
  }

  markPaid(b: Bill) { this.store.togglePaid(b, this.month().ym, true); }
}
