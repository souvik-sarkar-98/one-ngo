import { Component, input, output } from '@angular/core';
import { Btn } from '@onengo/web-kit';

/** The round create button, showing the ONEngo logo as its icon. Place it in the list's floating actions. */
@Component({
  selector: 'app-create-button',
  imports: [Btn],
  styleUrl: './styles/na-list-dashboard.css',
  template: `
    <button appBtn="primary" type="button" class="list-dashboard__fab" [attr.aria-label]="label()" [attr.title]="label()" (click)="pressed.emit()">
      <img src="/brand/onengo-fab-logo.png" alt="" width="32" height="32" style="border-radius: 50%; display: block;" />
    </button>
  `,
})
export class CreateButton {
  readonly label = input.required<string>();
  readonly pressed = output<void>();
}
