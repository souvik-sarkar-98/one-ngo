import { Component, inject, input, output, signal, effect } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { OperatorInsightContract } from '@onengo/platform/contracts';
import { Btn, FormProblems } from '@onengo/web-kit';
import { OperatorApi } from '../services/operator-api';
import { ago } from '../services/labels';

const messageOf = (error: unknown): string => error instanceof Error ? error.message : 'The request failed.';

/** What support keeps beside an organisation: tags to find it by and notes for the next person. Look-up operators may keep both. */
@Component({
  selector: 'op-organisation-notes',
  standalone: true, imports: [Btn, FormsModule, FormProblems],
  template: `<section class="card"><h2>Tags and notes</h2>
    <app-form-problems [message]="error()" />
    <form (ngSubmit)="saveTags()">
      <label>Tags (comma separated, lowercase)
        <input name="tags" [(ngModel)]="tagsText" autocomplete="off" placeholder="e.g. pilot, priority">
      </label>
      <div class="row"><span class="sp"></span><button appBtn size="sm" type="submit" [disabled]="!tagsChanged()">Save tags</button></div>
    </form>
    <h3 class="cap">Notes</h3>
    <form (ngSubmit)="addNote()">
      <label>Add a note<textarea placeholder="Enter a note" name="note" rows="2" maxlength="1000" [(ngModel)]="note"></textarea></label>
      <div class="row"><span class="sp"></span><button appBtn size="sm" type="submit" [disabled]="!note.trim()">Add note</button></div>
    </form>
    <div class="list">
      @for (item of insight().notes; track item.id) {
        <div class="line attn">
          <span class="who"><b>{{ item.body }}</b><span class="muted">{{ item.author }} · {{ when(item.at) }}</span></span>
          @if (item.author === api.session()?.display) {
            <button appBtn size="sm" type="button" (click)="remove(item.id)">Remove</button>
          }
        </div>
      } @empty { <p class="muted" style="padding:12px">No notes yet.</p> }
    </div>
  </section>`,
})
export class OrganisationNotes {
  readonly api = inject(OperatorApi);
  readonly code = input.required<string>();
  readonly insight = input.required<OperatorInsightContract>();
  readonly changed = output<void>();
  readonly error = signal('');
  tagsText = '';
  note = '';

  constructor() {
    effect(() => { this.tagsText = this.insight().tags.join(', '); });
  }

  when(value: string): string { return ago(value); }
  private parsed(): string[] { return [...new Set(this.tagsText.split(',').map((tag) => tag.trim().toLowerCase()).filter(Boolean))].sort(); }
  tagsChanged(): boolean { return this.parsed().join(',') !== [...this.insight().tags].sort().join(','); }

  async saveTags(): Promise<void> { await this.run(() => this.api.setTags(this.code(), this.parsed())); }
  async addNote(): Promise<void> { await this.run(() => this.api.addNote(this.code(), this.note.trim())); this.note = ''; }
  async remove(id: string): Promise<void> { await this.run(() => this.api.removeNote(this.code(), id)); }

  private async run(action: () => Promise<unknown>): Promise<void> {
    this.error.set('');
    try { await action(); this.changed.emit(); } catch (error) { this.error.set(messageOf(error)); }
  }
}