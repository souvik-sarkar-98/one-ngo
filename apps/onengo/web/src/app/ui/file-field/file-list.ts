import { Component, DestroyRef, effect, inject, input, output, signal, untracked } from '@angular/core';
import { fileBadge, formatSize, isImage, isPdf, type FileInfo } from '../../core/fields/files';
import { t } from '../../core/i18n/i18n';
import { Files } from '../../services/files';
import { TranslatePipe } from '../../services/i18n';
import { Btn, LoadingState } from '@onengo/web-kit';

type Loaded = { state: 'loading' } | { state: 'ready'; info: FileInfo } | { state: 'failed'; message: string };

/**
 * Stored files: one row per file with a thumbnail for images, its name and
 * size, and Download (or Remove while editing). Tapping a thumbnail or a
 * name previews it in place; Back returns to the list.
 */
@Component({
  selector: 'app-file-list',
  imports: [LoadingState, Btn, TranslatePipe],
  styles: `
    :host {
      display: block;
    }
    .file-list__row {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 8px 0;
      border-bottom: 1px solid rgba(148, 163, 184, 0.18);
    }
    .file-list__badge {
      flex: 0 0 34px;
      height: 34px;
      border-radius: 8px;
      display: grid;
      place-items: center;
      font-size: 0.58rem;
      font-weight: 700;
      background: var(--surface-sunk);
      color: #475569;
      overflow: hidden;
    }
    .file-list__badge img {
      width: 100%;
      height: 100%;
      object-fit: cover;
    }
    .file-list__main {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .file-list__name {
      border: 0;
      padding: 0;
      background: none;
      text-align: start;
      font: 600 0.8rem/1.3 inherit;
      color: inherit;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .file-list__name[data-previewable='true'] {
      cursor: pointer;
      color: var(--primary-700, #1d4ed8);
    }
    .file-list__meta {
      font-size: 0.72rem;
      color: var(--grey-500);
    }
    .file-list__meta[data-error='true'] {
      color: var(--bad);
    }
    .file-list__preview img {
      display: block;
      width: 100%;
      max-height: 60vh;
      object-fit: contain;
      border-radius: 10px;
      background: var(--th-bg);
      touch-action: pinch-zoom;
    }
    .file-list__card {
      text-align: center;
      padding: 22px 12px;
      border: 1px solid var(--line-soft);
      border-radius: 12px;
    }
    .file-list__card .file-list__badge {
      margin: 0 auto 10px;
      width: 48px;
      height: 48px;
      color: var(--bad);
      background: var(--badge-bad-bg);
    }
    .file-list__actions {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 8px;
    }
    /* Phones: a larger thumbnail to tap, names that wrap instead of cutting off, and preview buttons that share the full width. */
    @media (max-width: 759.98px) {
      .file-list__row {
        gap: 12px;
        padding: 10px 0;
      }
      .file-list__badge {
        flex-basis: 44px;
        width: 44px;
        height: 44px;
      }
      .file-list__name {
        min-height: 24px;
        white-space: normal;
        overflow-wrap: anywhere;
      }
      .file-list__actions > * {
        flex: 1 1 0;
      }
    }
  `,
  template: `
    @if (previewing(); as p) {
      <div class="file-list__preview" role="region" [attr.aria-label]="p.name">
        @if (isImage(p)) {
          @if (images()[p.id]; as src) {
            <img [src]="src" [alt]="p.name" />
          } @else {
            <app-loading-state showLabel [label]="'ui.common.loading' | t" />
          }
        } @else {
          <div class="file-list__card">
            <div class="file-list__badge">{{ badge(p) }}</div>
            <b>{{ p.name }}</b>
            <div class="file-list__meta">{{ size(p.size) }}</div>
          </div>
        }
        @if (problem()) {
          <div class="file-list__meta" data-error="true" role="alert">{{ problem() }}</div>
        }
        <div class="file-list__actions">
          <button appBtn type="button" (click)="closePreview()">{{ 'ui.common.back' | t }}</button>
          @if (isPdf(p)) {
            <button appBtn type="button" [disabled]="!pdfUrl()" (click)="openPdf()">{{ 'ui.fields.files.open' | t }}</button>
          }
          <button appBtn="primary" type="button" (click)="download(p.id)">{{ 'ui.fields.files.download' | t }}</button>
        </div>
      </div>
    } @else {
      @for (id of ids(); track id) {
        @let info = infoOf(id);
        <div class="file-list__row">
          <span class="file-list__badge" aria-hidden="true">
            @if (images()[id]; as src) {
              <img [src]="src" alt="" />
            } @else if (info) {
              {{ badge(info) }}
            }
          </span>
          <div class="file-list__main">
            @if (info) {
              <button type="button" class="file-list__name" [attr.data-previewable]="canPreview(info)" [disabled]="!canPreview(info)" (click)="preview(info)">
                {{ info.name }}
              </button>
              <span class="file-list__meta">{{ size(info.size) }}</span>
            } @else if (failureOf(id); as failure) {
              <span class="file-list__meta" data-error="true">{{ failure }}</span>
            } @else {
              <app-loading-state inline showLabel [label]="'ui.common.loading' | t" />
            }
          </div>
          @if (removable()) {
            <button appBtn type="button" [attr.aria-label]="'ui.common.remove' | t" (click)="remove.emit(id)">✕</button>
          } @else if (info) {
            <button appBtn type="button" (click)="download(id)">{{ 'ui.fields.files.download' | t }}</button>
          }
        </div>
      }
    }
  `,
})
export class AttachedFiles {
  private readonly files = inject(Files);
  readonly ids = input.required<string[]>();
  /** In a form: rows offer Remove instead of Download. */
  readonly removable = input(false);
  readonly remove = output<string>();

  readonly loaded = signal<Record<string, Loaded>>({});
  readonly images = signal<Record<string, string>>({});
  readonly previewing = signal<FileInfo | null>(null);
  readonly pdfUrl = signal<string | null>(null);
  readonly problem = signal('');
  readonly isImage = isImage;
  readonly isPdf = isPdf;
  readonly badge = fileBadge;
  readonly size = formatSize;

  constructor() {
    effect(() => {
      const ids = this.ids();
      untracked(() => ids.forEach((id) => this.load(id)));
    });
    inject(DestroyRef).onDestroy(() => this.releasePdf());
  }

  infoOf(id: string): FileInfo | null {
    const l = this.loaded()[id];
    return l?.state === 'ready' ? l.info : null;
  }

  failureOf(id: string): string | null {
    const l = this.loaded()[id];
    return l?.state === 'failed' ? l.message : null;
  }

  canPreview(f: FileInfo): boolean {
    return isImage(f) || isPdf(f);
  }

  preview(f: FileInfo): void {
    this.problem.set('');
    this.previewing.set(f);
    if (isPdf(f)) {
      this.files.objectUrl(f.id).then(
        (url) => (this.previewing()?.id === f.id ? this.pdfUrl.set(url) : this.files.release(url)),
        (e: unknown) => this.problem.set(message(e)),
      );
    }
  }

  closePreview(): void {
    this.releasePdf();
    this.previewing.set(null);
  }

  openPdf(): void {
    const url = this.pdfUrl();
    if (url) this.files.open(url);
  }

  download(id: string): void {
    this.problem.set('');
    this.files.download(id).catch((e: unknown) => this.problem.set(message(e)));
  }

  private releasePdf(): void {
    const url = this.pdfUrl();
    if (url) this.files.release(url);
    this.pdfUrl.set(null);
  }

  private load(id: string): void {
    if (this.loaded()[id]) return;
    this.loaded.update((m) => ({ ...m, [id]: { state: 'loading' } }));
    this.files.info(id).then(
      (info) => {
        this.loaded.update((m) => ({ ...m, [id]: { state: 'ready', info } }));
        if (isImage(info)) this.files.image(id).then((src) => this.images.update((m) => ({ ...m, [id]: src })), () => undefined);
      },
      (e: unknown) => this.loaded.update((m) => ({ ...m, [id]: { state: 'failed', message: message(e) } })),
    );
  }
}

function message(e: unknown): string {
  return e instanceof Error && e.message ? e.message : t('ui.common.somethingWentWrong');
}
