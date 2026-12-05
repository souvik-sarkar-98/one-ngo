#!/usr/bin/env node
/**
 * Signs one operator in through the sandbox "Demo sign-in" provider and hands the session to the next step.
 * Used for the shared-session test (C-03), where every virtual user acts on the same session.
 *
 *   node tests/perf/jmeter/make-session.mjs --console-url https://console.example.com --operator operator.full@onengo.local
 *
 * The same four steps as the JMeter plan's AUTH-01 to AUTH-04: start sign-in on the console, open the provider's page,
 * post the demo form, follow the callback back to the console. The session is then checked with /op/auth/session.
 *
 * The session value is never printed. In GitHub Actions it is masked in the log and written to GITHUB_ENV as
 * SESSION_COOKIES, which the JMeter plan reads from the environment. Outside Actions the script only checks that
 * sign-in works and says so, unless --print is given (then the value goes to standard output, for local use).
 */
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const COOKIE = '__Host-ngo_operator';

function parseArgs(argv) {
  const options = { consoleUrl: undefined, operator: 'operator.full@onengo.local', print: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value.`);
      return next;
    };
    if (arg === '--console-url') options.consoleUrl = value();
    else if (arg === '--operator') options.operator = value();
    else if (arg === '--print') options.print = true;
    else throw new Error(`Unknown argument '${arg}'.`);
  }
  return options;
}

/** Sign-in, with each redirect followed by hand so a surprise destination can be refused. */
export async function signIn({ consoleUrl, operator }, fetchImpl = fetch) {
  const base = new URL(consoleUrl);
  if (base.pathname !== '/' || base.search || base.username) throw new Error('--console-url must be a scheme and host only, such as https://console.example.com.');
  if (base.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(base.hostname)) throw new Error('Plain http is allowed only for localhost.');
  if (!/^[^@\s,]+@[^@\s,]+$/.test(operator)) throw new Error('--operator must be one email address.');

  const step = async (label, url, init = {}) => {
    const response = await fetchImpl(url, { redirect: 'manual', ...init });
    return { response, label };
  };
  const location = ({ response, label }) => {
    const value = response.headers.get('location');
    if (response.status !== 302 || !value) throw new Error(`${label}: expected a redirect, got HTTP ${response.status}.`);
    return new URL(value, response.url || base);
  };

  // 1. The console sends the browser to the identity provider.
  const authorize = location(await step('start sign-in', new URL('/op/auth/login', base)));
  if (!authorize.search) throw new Error('The provider address has no query string.');

  // 2. The provider's page. Only the sandbox "Demo sign-in" page is accepted, because step 3 posts an email to it.
  const page = await step('provider page', authorize);
  const html = await page.response.text();
  if (page.response.status !== 200 || !html.includes('Demo sign-in')) {
    throw new Error('The identity provider is not the sandbox "Demo sign-in" page. For a real provider, sign in by hand and supply the session through the PERF_SESSION_COOKIES secret.');
  }

  // 3. Post the form the page would post: every query parameter, the email, and the decision.
  const form = `${authorize.search.slice(1)}&email=${encodeURIComponent(operator)}&decision=allow`;
  // The page posts back to its own address without the query string, as the JMeter plan does.
  const approve = await step('approve sign-in', new URL(authorize.pathname, authorize.origin), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form,
  });
  const callback = location(approve);

  // 4. Back to the console under test, whatever public address the provider was told.
  const back = await step('callback', new URL(callback.pathname + callback.search, base));
  if (back.response.status !== 302) throw new Error(`callback: expected a redirect, got HTTP ${back.response.status}.`);
  const setCookie = back.response.headers.getSetCookie?.() ?? [back.response.headers.get('set-cookie') ?? ''];
  const found = setCookie.map((line) => new RegExp(`^${COOKIE}=([^;\\s]+)`).exec(line)).find(Boolean);
  if (!found) throw new Error(`The console did not set the ${COOKIE} cookie. Is ${operator} allowed to sign in?`);
  const value = found[1];

  const check = await fetchImpl(new URL('/op/auth/session', base), { headers: { cookie: `${COOKIE}=${value}` } });
  const session = await check.json().catch(() => ({}));
  if (check.status !== 200 || session.authenticated !== true) throw new Error('The console did not accept the new session.');
  return value;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (!options.consoleUrl) throw new Error('--console-url is required.');
    const value = await signIn(options);
    if (process.env.GITHUB_ENV) {
      console.log(`::add-mask::${value}`);
      appendFileSync(process.env.GITHUB_ENV, `SESSION_COOKIES=${value}\n`);
      console.log('Signed the operator in; the session is in SESSION_COOKIES for the next steps (masked).');
    } else if (options.print) {
      console.log(value);
    } else {
      console.log(`Signed in ${options.operator} and the console accepted the session. Run again with --print to see the value (local use only).`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
