import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { AppStore } from '../../../core/app-store';
import { Api } from '../../../core/api.service';
import { Entry } from '../../../core/models';
import { InrPipe } from '../../../shared/pipes/inr.pipe';
import { personRow } from '../../../shared/utils/person-row';
import { entryKey, toggleEntry } from '../../../shared/utils/entry-actions';
import { Busy } from '../../../shared/directives/busy';
import { SortToggle, saveSort, savedSort, sortRows } from '../../../shared/ui/sort-toggle/sort-toggle';

/** Short "People owe you" list with "Mark received", sorted by name or amount. */
const SORT_KEY = 'monexp.sort.peopleOweYou';

@Component({
  selector: 'app-people-owe-you',
  imports: [InrPipe, Busy, SortToggle],
  templateUrl: './people-owe-you.html',
  styleUrl: './people-owe-you.scss',
})
export class PeopleOweYou {
  protected store = inject(AppStore);
  private api = inject(Api);
  readonly rows = input.required<Entry[]>();
  readonly pending = input.required<number>();
  /** Name or amount (biggest first by default) – remembered on this device. */
  protected readonly sort = signal(savedSort(SORT_KEY, { by: 'amount', dir: 'desc' }));
  /** Sorted by what's still owed (a part already received is taken off). */
  protected readonly view = computed(() =>
    sortRows(this.rows().map(personRow), this.sort(), (r) => r.r.name, (r) => (r.partial ? r.left : r.r.amount)));

  constructor() {
    effect(() => saveSort(SORT_KEY, this.sort()));
  }

  protected readonly entryKey = entryKey;
  toggle(r: Entry) { toggleEntry(this.api, this.store, r); }
}
