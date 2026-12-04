import { inject } from '@angular/core';
import { Router, type CanActivateFn, type Routes } from '@angular/router';
import type { OperatorActionContract } from '@onengo/platform/contracts';
import { CallbackPage, SignInPage, StepUpPage } from './sign-in/sign-in.page';
import { OperatorApi } from './services/operator-api';

/** The route needs this operator action. A signed-out visitor goes to sign-in; a signed-in operator without the action is refused. */
const operatorGuard = (action?: OperatorActionContract): CanActivateFn => async (_route, state) => {
  const api = inject(OperatorApi);
  const router = inject(Router);
  try {
    const session = api.session() ?? await api.loadSession();
    if (!session.authenticated) return router.createUrlTree(['/sign-in'], { queryParams: { next: state.url } });
    return action ? api.can(action) : true;
  } catch {
    return router.createUrlTree(['/sign-in'], { queryParams: { next: state.url } });
  }
};

/** Home is for every signed-in operator: it shows each section only for the actions the operator holds. */
const signedIn = operatorGuard();

const loadFind = () => import('./organisations/screens').then((m) => m.FindScreen);

export const routes: Routes = [
  { path: 'sign-in', component: SignInPage },
  { path: 'auth/callback', component: CallbackPage },
  { path: 'step-up', component: StepUpPage },
  { path: 'home', loadComponent: () => import('./home/home.screen').then((m) => m.HomeScreen), canActivate: [signedIn] },
  {
    path: 'organisations/requests',
    loadComponent: () => import('./organisations/requests.screen').then((m) => m.RequestsScreen),
    canActivate: [operatorGuard('status')],
  },
  { path: 'organisations', loadComponent: loadFind, canActivate: [operatorGuard('status')] },
  { path: 'organisations/find', loadComponent: loadFind, canActivate: [operatorGuard('status')] },
  {
    path: 'organisations/status',
    loadComponent: () => import('./organisations/screens').then((m) => m.StatusScreen),
    canActivate: [operatorGuard('status')],
  },
  {
    path: 'organisations/onboard',
    loadComponent: () => import('./organisations/screens').then((m) => m.OnboardScreen),
    canActivate: [operatorGuard('onboard')],
  },
  {
    path: 'organisations/sign-in',
    loadComponent: () => import('./organisations/sign-in.screen').then((m) => m.SignInScreen),
    canActivate: [operatorGuard('sign_in')],
  },
  {
    path: 'operators',
    loadComponent: () => import('./operators/operators.screen').then((m) => m.OperatorsScreen),
    canActivate: [operatorGuard('operators')],
  },
  {
    path: 'operators/:id',
    loadComponent: () => import('./operators/operators.screen').then((m) => m.OperatorScreen),
    canActivate: [operatorGuard('operators')],
  },
  {
    path: 'approvals',
    loadComponent: () => import('./approvals/approvals.screen').then((m) => m.ApprovalsScreen),
    canActivate: [operatorGuard('close')],
  },
  {
    path: 'activity',
    loadComponent: () => import('./activity/activity.screen').then((m) => m.ActivityScreen),
    canActivate: [operatorGuard('audit')],
  },
  { path: '', pathMatch: 'full', redirectTo: 'home' },
  { path: '**', redirectTo: 'home' },
];
