import { Component, computed, effect, inject, signal } from '@angular/core';
import { InrPipe } from '../../shared/pipes/inr.pipe';
import { YmPipe } from '../../shared/pipes/ym.pipe';
import { AppStore } from '../../core/app-store';
import { Api, errorMessage } from '../../core/api.service';
import { Installment, Plan } from '../../core/models';
import { InstallmentCard } from './installment-card/installment-card';
import { Icon } from '../../shared/ui/icon/icon';
import { Skeleton } from '../../shared/ui/skeleton/skeleton';

@Component({
  selector: 'app-installments',
  imports: [InstallmentCard, Icon, Skeleton, InrPipe, YmPipe],
  templateUrl: './installments.html',
  styleUrl: './installments.scss',
})
export class InstallmentsPage {
  protected store = inject(AppStore);
  private api = inject(Api);
  protected readonly list = signal<Installment[]>([]);
  protected readonly plans = signal<Plan[]>([]);
  protected readonly error = signal('');
  protected readonly editing = signal<string | null>(null);
  /** False until the first list arrives – placeholders show meanwhile. */
  protected readonly loaded = signal(false);

  /** All / I pay (my EMIs, Dad, SIP…) / I receive (friends' EMIs, people paying me back). */
  protected readonly filters = [
    { key: 'all', label: 'All' },
    { key: 'pay', label: 'I pay' },
    { key: 'receive', label: 'I receive' },
  ] as const;
  protected readonly filter = signal<'all' | 'pay' | 'receive'>('all');
  protected readonly shown = computed(() => {
    const f = this.filter();
    return this.list().filter((i) => f === 'all' || (f === 'pay' ? i.pays : i.receives));
  });
  protected readonly cards = computed(() => this.shown().map((i) => ({
    i, plan: i.type === 'plan' ? this.plans().find((p) => p.id === i.id) ?? null : null,
  })));
  /** Due in the month on screen, for the cards shown: what I pay, what I get back, and the difference. */
  protected readonly totals = computed(() => {
    const rows = this.shown();
    const pay = rows.filter((i) => i.pays).reduce((s, i) => s + i.thisMonth, 0);
    const receive = rows.filter((i) => i.receives).reduce((s, i) => s + i.thisMonth, 0);
    return { pay, receive, net: pay - receive, count: rows.filter((i) => i.thisMonth > 0).length };
  });
  protected readonly counts = computed(() => ({
    all: this.list().length, pay: this.list().filter((i) => i.pays).length, receive: this.list().filter((i) => i.receives).length,
  }));

  constructor() {
    effect(async () => {
      const ym = this.store.ym();
      this.store.version();
      try {
        const [list, plans] = await Promise.all([this.api.installments(ym), this.api.plans()]);
        this.list.set(list);
        this.plans.set(plans);
        this.loaded.set(true);
        this.error.set('');
      } catch (e) {
        this.error.set(errorMessage(e));
      }
    });
  }

  remove(i: Installment, plan: Plan | null) {
    const key = `remove:${i.id}`;
    if (plan) this.store.run(() => this.api.deletePlan(plan.id, this.store.ym()), { key });
    else this.store.run(() => this.api.deleteEmi(i.id), { key });
  }
}
