import { Component, DestroyRef, HostListener, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterOutlet } from '@angular/router';
import { AppBar, Breadcrumb, Btn, ConfirmDialog, initials, Nav, PageFrame, ShellFrame, Viewport, type Crumb, type NavItem } from '@onengo/web-kit';
import { filter } from 'rxjs';
import { OperatorApi } from './services/operator-api';

@Component({
  selector: 'op-root',
  standalone: true,
  imports: [AppBar, Breadcrumb, Btn, ConfirmDialog, Nav, PageFrame, RouterOutlet, ShellFrame],
  template: `<app-shell-frame [bottom]="viewport.narrow()">
    <app-bar shellBar product="OneNGO" context="Operator console" [initials]="mark()" [accountLabel]="api.session()?.display ?? 'Account'" />
    @if (api.session()?.authenticated && destinations().length && !viewport.narrow()) {
      <app-nav shellRail [items]="destinations()" [active]="active()" position="rail" label="Console" (navigate)="go($event)" (command)="command($event)" />
    }
    @if (api.session()?.authenticated && expiring()) {
      <div shellAbove class="session-banner" [attr.role]="minutesLeft()! <= 0 ? 'alert' : 'status'">
        <span>{{ countdown() }}</span>
        <button appBtn size="sm" (click)="signInAgain()">Sign in again</button>
      </div>
    }
    @if (api.session()?.authenticated && crumbs().length) {
      <app-breadcrumb shellAbove [crumbs]="crumbs()" [narrow]="viewport.narrow()" (navigate)="go($event)" />
    }
    <app-page-frame><router-outlet /></app-page-frame>
    @if (api.session()?.authenticated && destinations().length && viewport.narrow()) {
      <app-nav shellBottom [items]="destinations()" [active]="active()" position="bottom" label="Console" (navigate)="go($event)" (command)="command($event)" />
    }
    @if (confirmSignOut()) {
      <app-confirm-dialog
        shellOverlay
        title="Sign out?"
        text="You will be signed out on this device and will need to sign in again."
        confirmLabel="Sign out"
        [busy]="signingOut()"
        (confirm)="signOut()"
        (cancel)="cancelSignOut()" />
    }
  </app-shell-frame>`,
  styles: `:host { display: block; }`,
})
export class App {
  readonly api = inject(OperatorApi);
  readonly viewport = inject(Viewport);
  readonly confirmSignOut = signal(false);
  private readonly now = signal(Date.now());
  /** Whole minutes left in the sign-in, or null when the server did not say. */
  readonly minutesLeft = computed(() => {
    const end = this.api.session()?.expiresAt;
    return end ? Math.ceil((Date.parse(end) - this.now()) / 60_000) : null;
  });
  /** The warning shows for the last quarter hour, so a long form is not lost without notice. */
  readonly expiring = computed(() => { const m = this.minutesLeft(); return m !== null && m <= 15; });
  readonly countdown = computed(() => {
    const m = this.minutesLeft() ?? 0;
    if (m <= 0) return 'Your sign-in has ended. Sign in again to carry on; you will come back to this page.';
    return `Your sign-in ends in ${m} ${m === 1 ? 'minute' : 'minutes'}. Sign in again to keep working; you will come back to this page.`;
  });
  readonly approvalsWaiting = signal(0);
  readonly signingOut = signal(false);
  readonly active = signal('organisations');
  readonly crumbs = signal<Crumb[]>([]);
  readonly mark = computed(() => initials(this.api.session()?.display ?? ''));
  readonly destinations = computed<NavItem[]>(() => {
    const items: NavItem[] = [];
    if (this.api.session()?.authenticated) items.push({ key: 'home', label: 'Home', icon: 'home', link: '/home' });
    if (this.api.can('status')) {
      items.push({ key: 'organisations', label: 'Organisations', icon: 'search', link: '/organisations' });
    }
    if (this.api.can('onboard')) items.push({ key: 'onboard', label: 'Onboard', icon: 'add', link: '/organisations/onboard' });
    if (this.api.can('operators')) items.push({ key: 'operators', label: 'Operators', icon: 'people', link: '/operators' });
    if (this.api.can('close')) items.push({ key: 'approvals', label: 'Approvals', icon: 'check', link: '/approvals', badge: this.approvalsWaiting() });
    if (this.api.can('audit')) items.push({ key: 'activity', label: 'Activity', icon: 'records', link: '/activity' });
    if (this.api.session()?.authenticated) items.push({ key: 'signout', label: 'Sign out', icon: 'logout', link: '', command: 'sign-out' });
    return items;
  });
  private readonly router = inject(Router);

  constructor() {
    const destroyRef = inject(DestroyRef);
    this.follow(this.router.url);
    this.router.events.pipe(filter((event): event is NavigationEnd => event instanceof NavigationEnd), takeUntilDestroyed(destroyRef))
      .subscribe((event) => { this.follow(event.urlAfterRedirects); void this.refreshApprovals(); });
    const tick = setInterval(() => this.now.set(Date.now()), 30_000);
    destroyRef.onDestroy(() => clearInterval(tick));
  }

  /** Signs in again and returns to the page being viewed. */
  signInAgain(): void { this.api.signIn(location.pathname + location.search); }

  /** Close requests that someone else raised and this operator may decide. A failure just hides the badge. */
  private async refreshApprovals(): Promise<void> {
    if (!this.api.can('close')) { this.approvalsWaiting.set(0); return; }
    try {
      const a = (await this.api.home()).approvals;
      this.approvalsWaiting.set(a ? Math.max(0, a.pending - a.mine) : 0);
    } catch { this.approvalsWaiting.set(0); }
  }

  go(link: string): void {
    void this.router.navigateByUrl(link);
  }

  command(name: string): void {
    if (name === 'sign-out') this.confirmSignOut.set(true);
  }

  @HostListener('document:keydown.escape')
  cancelSignOut(): void {
    if (!this.signingOut()) this.confirmSignOut.set(false);
  }

  async signOut(): Promise<void> {
    if (this.signingOut()) return;
    this.signingOut.set(true);
    try {
      await this.api.logout();
    } catch {
      this.signingOut.set(false);
    }
  }

  private follow(url: string): void {
    const path = url.split('?')[0] ?? '';
    this.active.set(this.activeFor(path));
    this.crumbs.set(this.crumbsFor(path));
  }

  private activeFor(path: string): string {
    if (path.startsWith('/home')) return 'home';
    if (path.includes('/onboard') && !path.includes('/requests')) return 'onboard';
    if (path.startsWith('/operators')) return 'operators';
    if (path.startsWith('/activity')) return 'activity';
    if (path.startsWith('/approvals')) return 'approvals';
    return 'organisations';
  }

  private crumbsFor(path: string): Crumb[] {
    if (path.startsWith('/home')) return [{ label: 'Home' }];
    if (path.startsWith('/organisations/requests')) return [{ label: 'Organisations', href: '/organisations' }, { label: 'Onboarding requests' }];
    if (path.startsWith('/organisations/status') || path.startsWith('/organisations/sign-in')) {
      return [{ label: 'Organisations', href: '/organisations' }, { label: path.includes('sign-in') ? 'Sign-in' : 'Organisation' }];
    }
    if (path.startsWith('/organisations/onboard')) return [{ label: 'Onboard' }];
    if (path.startsWith('/organisations')) return [{ label: 'Organisations' }];
    if (/^\/operators\/.+/.test(path)) return [{ label: 'Operators', href: '/operators' }, { label: 'Operator' }];
    if (path.startsWith('/operators')) return [{ label: 'Operators' }];
    if (path.startsWith('/activity')) return [{ label: 'Activity' }];
    if (path.startsWith('/approvals')) return [{ label: 'Approvals' }];
    return [];
  }
}
