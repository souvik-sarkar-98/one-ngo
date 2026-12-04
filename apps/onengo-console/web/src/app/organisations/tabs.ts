import { Component, input } from '@angular/core';
import { RouterLink } from '@angular/router';

/** The two views of organisations: the organisations themselves, and the requests that opened them. */
@Component({
  selector: 'op-organisation-tabs',
  standalone: true, imports: [RouterLink],
  template: `<nav class="tabs" aria-label="Organisations">
    <a routerLink="/organisations" [class.on]="active() === 'list'" [attr.aria-current]="active() === 'list' ? 'page' : null">Organisations</a>
    <a routerLink="/organisations/requests" [class.on]="active() === 'requests'" [attr.aria-current]="active() === 'requests' ? 'page' : null">Onboarding requests</a>
  </nav>`,
})
export class OrganisationTabs {
  readonly active = input<'list' | 'requests'>('list');
}
