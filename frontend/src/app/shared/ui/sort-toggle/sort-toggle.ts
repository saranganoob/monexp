import { Component, model } from '@angular/core';

export type SortBy = 'name' | 'amount';
export interface SortState { by: SortBy; dir: 'asc' | 'desc'; }

/** The first time a column is picked: names A → Z, amounts biggest first. */
const FIRST_DIR: Record<SortBy, SortState['dir']> = { name: 'asc', amount: 'desc' };

/** Sort a list by its name or amount (biggest first by default). */
export function sortRows<T>(rows: T[], s: SortState, name: (r: T) => string, amount: (r: T) => number): T[] {
  const sign = s.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => sign * (s.by === 'name'
    ? name(a).localeCompare(name(b), 'en', { sensitivity: 'base' })
    : amount(a) - amount(b)));
}

/** Remembered per list on this device (e.g. "Still to pay" keeps its own order). */
export function savedSort(key: string, fallback: SortState): SortState {
  try {
    const s = JSON.parse(localStorage.getItem(key) ?? 'null') as SortState | null;
    return s && (s.by === 'name' || s.by === 'amount') && (s.dir === 'asc' || s.dir === 'desc') ? s : fallback;
  } catch { return fallback; }
}
export function saveSort(key: string, s: SortState) {
  try { localStorage.setItem(key, JSON.stringify(s)); } catch { /* storage blocked – fine for this visit */ }
}

/**
 * [ Name | Amount ↓ ] – a small pill toggle. Tapping the other pill switches to it;
 * tapping the active one flips the direction (↑ / ↓).
 */
@Component({
  selector: 'app-sort-toggle',
  template: `
    <div class="pills" role="group" [attr.aria-label]="'Sort by'">
      @for (o of options; track o.by) {
        <button type="button" class="pill" [class.is-on]="value().by === o.by" [attr.aria-pressed]="value().by === o.by"
          [attr.aria-label]="'Sort by ' + o.label.toLowerCase() + (value().by === o.by ? (value().dir === 'asc' ? ', ascending' : ', descending') : '')"
          (click)="pick(o.by)">
          {{ o.label }}@if (value().by === o.by) {<span class="dir" aria-hidden="true">{{ value().dir === 'asc' ? '↑' : '↓' }}</span>}
        </button>
      }
    </div>`,
  styles: `
    .pills { display: inline-flex; padding: 2px; gap: 2px; border-radius: 999px; background: var(--sub); border: 1px solid var(--hair); }
    .pill { font: inherit; font-size: 12px; font-weight: 600; color: var(--muted); background: none; border: 0; border-radius: 999px;
      min-height: 26px; padding: 0 10px; cursor: pointer; display: inline-flex; align-items: center; gap: 3px; touch-action: manipulation;
      transition: background .2s ease, color .2s ease, transform var(--press) ease-out;
      &:hover { color: var(--ink-2); }
      &:active { transform: scale(.96); }
      &.is-on { background: var(--sel); color: var(--accent-ink); box-shadow: 0 1px 2px rgba(15, 23, 42, .08); }
      &:focus-visible { outline: 2px solid var(--accent-ink); outline-offset: 1px; } }
    .dir { font-size: 11px; }
    @media (prefers-reduced-motion: reduce) { .pill { transition: none; } }
  `,
})
export class SortToggle {
  readonly value = model.required<SortState>();
  protected readonly options = [{ by: 'name' as SortBy, label: 'Name' }, { by: 'amount' as SortBy, label: 'Amount' }];

  protected pick(by: SortBy) {
    const v = this.value();
    this.value.set(v.by === by ? { by, dir: v.dir === 'asc' ? 'desc' : 'asc' } : { by, dir: FIRST_DIR[by] });
  }
}
