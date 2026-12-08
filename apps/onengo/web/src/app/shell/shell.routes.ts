import type { Routes } from '@angular/router';
import { provideUpdates } from '../pwa/update-prompt';
import { provideFieldDates } from '../ui/date-adapter';
import { ShellScreen } from './shell.screen';

/**
 * The shell around `children`, with the service worker client its update prompt needs, loaded with the shell.
 * It also provides the date adapter, because any screen in the shell can open a form sheet with a date field,
 * such as the report parameters.
 */
export const shellRoutes = (children: Routes): Routes => [
  { path: '', component: ShellScreen, providers: [provideUpdates(), provideFieldDates()], children },
];
