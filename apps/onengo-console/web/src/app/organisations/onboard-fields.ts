/**
 * Which form control an onboarding validation path belongs to, so the message can sit under that control.
 * Values are the `name` of the control on the onboard form. A path with no control (the request id, or a
 * registration field the form does not show) returns null and is listed in the summary instead.
 */
const CONTROL_OF_PATH: Readonly<Record<string, string>> = {
  'organisation.code': 'code',
  'organisation.displayName': 'displayName',
  'organisation.legalName': 'legalName',
  'organisation.contact.email': 'email',
  'organisation.contact.phone': 'phone',
  'organisation.contact.website': 'website',
  'organisation.address.line1': 'line1',
  'organisation.address.line2': 'line2',
  'organisation.address.city': 'city',
  'organisation.address.state': 'state',
  'organisation.address.postalCode': 'postalCode',
  'organisation.address.country': 'country',
  'organisation.timezone': 'timezone',
  'organisation.defaultLanguage': 'language',
  'organisation.region': 'region',
  'administrator.name': 'adminName',
  'administrator.email': 'adminEmail',
  'financialYear.startMonth': 'startMonth',
  'financialYear.current': 'fiscalYear',
  receiptPrefix: 'receiptPrefix',
};

/**
 * The control for one issue path. `keptRows` lists the form row each planned registration came from, because
 * rows left blank are not sent: planned index 0 may be form row 2.
 */
export function controlOf(path: string, keptRows: readonly number[]): string | null {
  const registration = /^organisation\.registrations\[(\d+)\]\.(type|number)$/.exec(path);
  if (registration) {
    const row = keptRows[Number(registration[1])];
    return row === undefined ? null : `${registration[2]}${row}`;
  }
  if (/^modules(\[\d+\])?$/.test(path)) return 'modules';
  return CONTROL_OF_PATH[path] ?? null;
}
