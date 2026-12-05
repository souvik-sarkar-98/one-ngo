// The main application plan (main-app.jmx): members of one organisation, plus anonymous visitors.
import { assertion, bp, cdata, esc, headerManager, http, httpDefaults as defaults, ifController, ip, json, leaf, percent, regex, simple, sp, tidy, tree, whileController } from './jmx.mjs';

const A = '${APP_URL}';
const SIGNED_IN = "${__groovy(vars.get('signed_in') == 'true')}";
const KEEP_GOING = "${__groovy((vars.get('end_ms') as long) > System.currentTimeMillis())}";
// No commas inside a JMeter function argument, or it is split into several arguments.
const TOKEN_OLD = "${__groovy(System.currentTimeMillis() - (vars.get('token_ms') as long) > ((props.getProperty('refresh_after_s') ?: '600') as long) * 1000L)}";
const HAS = (name) => `\${__groovy(vars.get('${name}') != null && vars.get('${name}') != 'NONE')}`;
const WRITES_ON = "${__groovy(props.getProperty('writes') == 'true')}";
const EXPORTS_ON = "${__groovy(props.getProperty('exports') == 'true')}";

// ---- scripts --------------------------------------------------------------------------------------------------
const CHECK_SETTINGS = `
// Refuses to start with settings that could hurt the application or point at the wrong place.
def problems = []
def url = (props.getProperty('app_url') ?: '').trim()
URI uri = null
try { uri = new URI(url) } catch (Exception ignored) { }
def clean = uri != null && !uri.rawPath && uri.rawQuery == null && uri.userInfo == null
if (uri == null || !(uri.scheme in ['http', 'https']) || !uri.host || !clean) {
  problems << "app_url must look like https://app.example.com: scheme and host, optional port, no path, no trailing slash, no login (got '" + url + "')."
}
def isLocal = uri != null && uri.host in ['localhost', '127.0.0.1']
if (uri != null && uri.scheme == 'http' && !isLocal) problems << 'Plain http is allowed only for localhost.'

def tenant = (props.getProperty('tenant') ?: '').trim()
if (!(tenant ==~ /[a-z][a-z0-9-]{1,38}[a-z0-9]/)) problems << "tenant must be the organisation key, such as riverbank (got '" + tenant + "')."

def whole = { String name, String fallback, int low, int high ->
  def v = (props.getProperty(name) ?: fallback).trim()
  if (!(v ==~ /\\d{1,9}/) || (v as int) < low || (v as int) > high) {
    problems << name + ' must be a whole number from ' + low + ' to ' + high + " (got '" + v + "')."
  }
}
whole('users', '10', 1, 40)
whole('anon_users', '2', 0, 10)
whole('rampup', '30', 0, 600)
whole('duration', '300', 10, 14400)
whole('think_ms', '2000', 0, 60000)
whole('think_var_ms', '3000', 0, 60000)
whole('refresh_after_s', '600', 60, 840)

def type = (props.getProperty('record_type') ?: 'donation').trim()
if (!(type ==~ /[A-Za-z][A-Za-z0-9_-]{0,63}/)) problems << "record_type is not a valid record type key (got '" + type + "')."

def identities = (props.getProperty('identities') ?: '').split(',')*.trim().findAll { it }
if (identities.isEmpty() || identities.any { !(it ==~ /[^@\\s,]+@[^@\\s,]+/) }) {
  problems << 'identities must be one or more comma-separated member emails.'
}
if (!System.getenv('APP_PASSWORD')) problems << 'Set the APP_PASSWORD environment variable to the members password (not a -J property, so it stays out of jmeter.log).'

['writes', 'exports'].each { name ->
  if (!((props.getProperty(name) ?: 'false') in ['true', 'false'])) problems << name + ' must be true or false.'
}
if (props.getProperty('writes') == 'true' && !isLocal && (props.getProperty('confirm_writes') ?: '') != tenant) {
  problems << 'writes=true creates real donations, receipts and journal entries. On a deployment that is not localhost, also pass -Jconfirm_writes=' + tenant + ' to confirm.'
}
def message = problems ? problems.join(' ') : 'Settings are valid.'
SampleResult.setResponseData(message, 'UTF-8')
SampleResult.setResponseMessage(message)
SampleResult.setSuccessful(problems.isEmpty())
`;

const BUILD_LOGIN = `
// Thread 1 takes the first member, thread 2 the second, and so on. The body is built here so the password
// is JSON-escaped and never appears in the test plan, the results file or jmeter.log.
def identities = (props.getProperty('identities') ?: '').split(',')*.trim().findAll { it }
def email = identities[ctx.threadNum % identities.size()]
vars.put('email', email)
vars.put('login_body', groovy.json.JsonOutput.toJson([tenant: props.getProperty('tenant').trim(), email: email, password: System.getenv('APP_PASSWORD')]))
`;

const MARK_SIGNED_IN = `
def token = vars.get('access_token')
def ok = prev.isSuccessful() && token != null && token != 'NONE'
vars.put('signed_in', ok ? 'true' : 'false')
vars.put('token_ms', String.valueOf(System.currentTimeMillis()))
def seconds = (props.getProperty('duration') ?: '300') as long
vars.put('end_ms', String.valueOf(System.currentTimeMillis() + seconds * 1000L))
if (!ok) {
  prev.setSuccessful(false)
  log.warn('Sign-in failed for thread ' + ctx.threadNum + '; this user will not run the workload.')
}
`;

const KEEP_REFRESHED = `
// Takes the new access token and the rotated refresh token. A failed refresh keeps the old ones, so the
// next calls show up as errors rather than silently signing in again. Either way the next try waits a
// full refresh_after_s, so one failure is one error and not one per visit.
vars.put('token_ms', String.valueOf(System.currentTimeMillis()))
def token = vars.get('new_access_token')
if (prev.isSuccessful() && token != null && token != 'NONE') {
  vars.put('access_token', token)
  def refresh = vars.get('new_refresh_token')
  if (refresh != null && refresh != 'NONE') vars.put('refresh_token', refresh)
} else {
  prev.setSuccessful(false)
}
`;

const PICK_TERM = `
// A search word that matches some donors in both the sample organisation and the volume data.
def words = ['ravi', 'kumar', 'meera', 'iyer', 'asha', 'menon', 'priya', 'nair', 'pdon']
vars.put('search_term', words[new Random().nextInt(words.size())])
`;

const PICK_OFFSET = `
// A random deep page, to exercise OFFSET paging.
def total = (vars.get('list_total') ?: '0') as int
def pages = Math.min(total - 25, 10000).intdiv(25)
vars.put('page_offset', pages > 0 ? String.valueOf(new Random().nextInt(pages) * 25) : '0')
`;

// ---- helpers --------------------------------------------------------------------------------------------------
const scriptSampler = (name, code) =>
  leaf(`<JSR223Sampler guiclass="TestBeanGUI" testclass="JSR223Sampler" testname="${esc(name)}" enabled="true">
${sp('cacheKey', 'true')}
${sp('filename', '')}
${sp('parameters', '')}
<stringProp name="script">${cdata(code.trim())}</stringProp>
${sp('scriptLanguage', 'groovy')}
</JSR223Sampler>`);

const scriptElement = (kind, name, code) =>
  leaf(`<JSR223${kind} guiclass="TestBeanGUI" testclass="JSR223${kind}" testname="${esc(name)}" enabled="true">
${sp('cacheKey', 'true')}
${sp('filename', '')}
${sp('parameters', '')}
<stringProp name="script">${cdata(code.trim())}</stringProp>
${sp('scriptLanguage', 'groovy')}
</JSR223${kind}>`);

/** Pauses this user between visits: think_ms plus a random 0 to think_var_ms. Not a sample, so it is not in the results. */
const pause = (name) =>
  leaf(`<TestAction guiclass="TestActionGui" testclass="TestAction" testname="${esc(name)}" enabled="true">
${ip('ActionProcessor.action', 1)}
${ip('ActionProcessor.target', 0)}
${sp('ActionProcessor.duration', '${__Random(${__P(think_ms,2000)},${__intSum(${__P(think_ms,2000)},${__P(think_var_ms,3000)})})}')}
</TestAction>`);

const userVariables = (variables) =>
  `<elementProp name="TestPlan.user_defined_variables" elementType="Arguments" guiclass="ArgumentsPanel" testclass="Arguments" testname="User Defined Variables" enabled="true">
<collectionProp name="Arguments.arguments">
${variables
  .map(
    ([name, value]) => `<elementProp name="${name}" elementType="Argument">
${sp('Argument.name', name)}
${sp('Argument.value', value)}
${sp('Argument.metadata', '=')}
</elementProp>`,
  )
  .join('\n')}
</collectionProp>
</elementProp>`;

const threadGroup = (kind, name, { users, ramp, forever = false, duration = '', onError = 'continue' }) =>
  `<${kind} guiclass="${kind === 'SetupThreadGroup' ? 'SetupThreadGroupGui' : 'ThreadGroupGui'}" testclass="${kind}" testname="${esc(name)}" enabled="true">
${sp('ThreadGroup.on_sample_error', onError)}
<elementProp name="ThreadGroup.main_controller" elementType="LoopController" guiclass="LoopControlPanel" testclass="LoopController" testname="Loop Controller" enabled="true">
${bp('LoopController.continue_forever', false)}
${sp('LoopController.loops', forever ? '-1' : '1')}
</elementProp>
${sp('ThreadGroup.num_threads', users)}
${sp('ThreadGroup.ramp_time', ramp)}
${bp('ThreadGroup.scheduler', forever)}
${sp('ThreadGroup.duration', duration)}
${sp('ThreadGroup.delay', '')}
${bp('ThreadGroup.same_user_on_next_iteration', true)}
</${kind}>`;

const ok200 = () => assertion('Is 200', 'code', 'equals', '200');
const jsonBody = () => headerManager('JSON body', [['Content-Type', 'application/json']]);
const get = (name, path, extra = []) => http(name, `${A}${path}`, { children: [ok200(), ...extra] });
const post = (name, path, body, extra = [], { status = '200' } = {}) =>
  http(name, `${A}${path}`, { method: 'POST', body, children: [jsonBody(), assertion(`Is ${status}`, 'code', 'equals', status), ...extra] });

// ---- workload -------------------------------------------------------------------------------------------------
const LATEST = '{"limit":25,"sort":{"field":"createdAt","dir":"desc"}}';

/** S-02: the calls the web app makes when it opens. */
const shellLoad = (prefix = 'SHELL') => [
  get(`${prefix}-01 who am I`, '/api/people/me'),
  get(`${prefix}-02 definitions`, '/api/runtime/definitions'),
  get(`${prefix}-03 messages`, '/api/runtime/messages'),
  get(`${prefix}-04 organisation`, '/api/organisation'),
  get(`${prefix}-05 approvals count`, '/api/approvals/count'),
  get(`${prefix}-06 notifications`, '/api/notifications'),
];

/** S-03: list the latest records and remember one id and the total, for the next calls. */
const listLatest = () =>
  post('REC-01 list latest', '/api/records/${RECORD_TYPE}/query', LATEST, [
    json('Pick a record id', 'record_id', '$.items[*].id', '0'),
    json('Total matches', 'list_total', '$.total', '1', '0'),
  ]);

const openApp = simple('Open the app (once per user)', [...shellLoad(), listLatest()]);

const visit = [
  percent('80% of visits: look at the latest records', 80, [
    listLatest(),
    ifController('A record was listed', HAS('record_id'), [percent('70%: open one', 70, [get('REC-02 open one record', '/api/records/${RECORD_TYPE}/${record_id}')])]),
  ]),
  percent('40% of visits: search', 40, [
    http('REC-04 search', `${A}/api/records/\${RECORD_TYPE}/query`, {
      method: 'POST',
      body: '{"search":"${search_term}","limit":25}',
      children: [scriptElement('PreProcessor', 'PICK_TERM', PICK_TERM), jsonBody(), assertion('Is 200', 'code', 'equals', '200')],
    }),
  ]),
  percent('30% of visits: a deep page', 30, [
    http('REC-03 deep page', `${A}/api/records/\${RECORD_TYPE}/query`, {
      method: 'POST',
      body: '{"limit":25,"offset":${page_offset},"sort":{"field":"createdAt","dir":"desc"}}',
      children: [scriptElement('PreProcessor', 'PICK_OFFSET', PICK_OFFSET), jsonBody(), assertion('Is 200', 'code', 'equals', '200')],
    }),
  ]),
  percent('20% of visits: filter and total', 20, [
    post('REC-05 filter paid with total', '/api/records/${RECORD_TYPE}/query', '{"statusIn":["paid"],"sort":{"field":"createdAt","dir":"desc"},"limit":25,"sum":["amount"]}'),
  ]),
  percent('25% of visits: finance', 25, [
    get('FIN-01 balances', '/api/money/balances?asOf=${AS_OF}'),
    get('FIN-02 trial balance', '/api/ledger/trial-balance?asOf=${AS_OF}'),
    get('FIN-03 money accounts', '/api/money/accounts', [json('Pick an account', 'account_key', '$[*].key', '0')]),
    ifController('An account was listed', HAS('account_key'), [percent('50%: open its ledger', 50, [get('FIN-04 account ledger', '/api/money/accounts/${account_key}/ledger?limit=50')])]),
  ]),
  percent('60% of visits: the app polls for news', 60, [get('POLL-01 approvals count', '/api/approvals/count'), get('POLL-02 notifications', '/api/notifications')]),
  percent('10% of visits: reports', 10, [
    get('RPT-01 report list', '/api/reports'),
    percent('50%: preview one', 50, [post('RPT-02 preview donation summary', '/api/reports/donationSummary/preview', '{"params":{"from":"${FROM_DATE}","to":"${AS_OF}"}}')]),
  ]),
  percent('10% of visits: reload the app', 10, shellLoad('SHELL')),
  ifController('Writes are on (writes=true)', WRITES_ON, [
    percent('20% of visits: take a donation', 20, [
      post('WRITE-01 create donation', '/api/records/donation', '{"donorName":"JMeter ${__threadNum} ${__time(HHmmss)}","amount":${__Random(100,5000)}}', [json('New record id', 'new_id', '$.record.id')], { status: '201' }),
      ifController('Created', HAS('new_id'), [
        post('WRITE-02 mark paid', '/api/records/donation/${new_id}/transitions/markPaid', '{"expectedVersion":1,"data":{"method":"cash","paidOn":"${AS_OF}"}}', [
          regex('Receipt address', 'receipt_id', '"open":"/print/receipt/([^"]+)"', { headers: false }),
        ]),
        ifController('A receipt was issued', HAS('receipt_id'), [get('WRITE-03 print receipt', '/api/print/receipt/${receipt_id}')]),
      ]),
    ]),
  ]),
  ifController('Exports are on (exports=true)', EXPORTS_ON, [percent('3% of visits: export all as CSV', 3, [get('EXPORT-01 records csv', '/api/records/${RECORD_TYPE}/export.csv')])]),
];

// ---- thread groups --------------------------------------------------------------------------------------------
const signIn = simple('Sign in (once per user)', [
  http('AUTH-01 sign in', `${A}/api/auth/login`, {
    method: 'POST',
    body: '${login_body}',
    children: [
      scriptElement('PreProcessor', 'BUILD_LOGIN', BUILD_LOGIN),
      jsonBody(),
      json('Access token', 'access_token', '$.accessToken'),
      regex('Refresh token', 'refresh_token', '(?im)^set-cookie:\\s*ngo_rt=([^;\\s]+)'),
      scriptElement('PostProcessor', 'MARK_SIGNED_IN', MARK_SIGNED_IN),
      ok200(),
      assertion('Has a token', 'body', 'contains', '"accessToken"'),
    ],
  }),
]);

const refreshIfOld = ifController('Access token is old: refresh it', TOKEN_OLD, [
  http('AUTH-02 refresh token', `${A}/api/auth/refresh`, {
    method: 'POST',
    // An empty POST would go out as a form post, which the server refuses with 415; it takes JSON.
    body: '{}',
    children: [
      headerManager('Refresh cookie', [
        ['Cookie', 'ngo_rt=${refresh_token}'],
        ['Content-Type', 'application/json'],
      ]),
      json('New access token', 'new_access_token', '$.accessToken'),
      regex('Rotated refresh token', 'new_refresh_token', '(?im)^set-cookie:\\s*ngo_rt=([^;\\s]+)'),
      scriptElement('PostProcessor', 'KEEP_REFRESHED', KEEP_REFRESHED),
      ok200(),
    ],
  }),
]);

const membersGroup = tree(threadGroup('ThreadGroup', 'Signed-in members (users property, at most 40)', { users: '${__P(users,10)}', ramp: '${__P(rampup,30)}' }), [
  signIn,
  ifController('Signed in', SIGNED_IN, [
    headerManager('Signed-in headers', [
      ['Authorization', 'Bearer ${access_token}'],
      ['Accept', 'application/json'],
    ]),
    openApp,
    whileController("Work until this user's time is up", KEEP_GOING, [pause('Think time between visits'), refreshIfOld, ...visit]),
  ]),
]);

// The organisation lookup has its own limit of 20 per minute per address, shared with public receipts and forms, so that
// guessing which organisation codes exist is slow. It is a security control, not something to raise for a test. A
// visitor therefore looks the organisation up once, as the sign-in page does on arrival; 10 visitors and the setUp
// check make 11, inside the limit.
const onceOnly = (name, children) =>
  tree(`<OnceOnlyController guiclass="OnceOnlyControllerGui" testclass="OnceOnlyController" testname="${esc(name)}" enabled="true"/>`, children);

const visitorsGroup = tree(threadGroup('ThreadGroup', 'Anonymous visitors (anon_users property, at most 10)', { users: '${__P(anon_users,2)}', ramp: '${__P(rampup,30)}', forever: true, duration: '${__P(duration,300)}' }), [
  onceOnly('On arrival (once per visitor)', [get('PUB-02 organisation lookup', '/api/auth/organisations/${TENANT}')]),
  pause('Think time between visits'),
  get('PUB-01 product name', '/api/product'),
  http('PUB-03 health', `${A}/health`, { children: [ok200(), assertion('Says ok', 'body', 'contains', '"status":"ok"')] }),
  get('PUB-04 ready', '/ready'),
]);

const setupGroup = tree(threadGroup('SetupThreadGroup', 'setUp: check settings, wake the application, find the organisation', { users: '1', ramp: '1', onError: 'stoptest' }), [
  scriptSampler('SETUP-01 check settings', CHECK_SETTINGS),
  http('SETUP-02 health (cold start)', `${A}/health`, { response: '90000', children: [ok200(), assertion('Says ok', 'body', 'contains', '"status":"ok"')] }),
  get('SETUP-03 organisation exists', '/api/auth/organisations/${TENANT}'),
]);

export function mainPlan() {
  const plan = `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3">
<hashTree>
${tree(
  `<TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="One Console: main application" enabled="true">
${sp('TestPlan.comments', 'Workload for the main application: members of one organisation (shell load, record list and search, finance reads, reports, optional donation writes) plus anonymous visitors. Settings come from -J properties: app_url and tenant (required), identities (comma-separated member emails, required), users (1-40, default 10), anon_users (0-10, default 2), rampup (default 30), duration (seconds each user works after signing in, default 300), think_ms and think_var_ms, record_type (default donation), writes (default false), confirm_writes (the tenant key, needed for writes on a deployment that is not localhost), exports (default false), refresh_after_s (default 600). The members password comes from the APP_PASSWORD environment variable. All requests come from one address, so the deployment under test needs PERF_RATE_LIMIT_API, PERF_RATE_LIMIT_AUTH and PERF_RATE_LIMIT_WEBHOOKS raised.')}
${bp('TestPlan.functional_mode', false)}
${bp('TestPlan.tearDown_on_shutdown', true)}
${bp('TestPlan.serialize_threadgroups', false)}
${userVariables([
  ['APP_URL', '${__P(app_url)}'],
  ['TENANT', '${__P(tenant)}'],
  ['RECORD_TYPE', '${__P(record_type,donation)}'],
  ['AS_OF', '${__groovy(java.time.LocalDate.now().toString())}'],
  ['FROM_DATE', '${__groovy(java.time.LocalDate.now().minusDays(365).toString())}'],
])}
${sp('TestPlan.user_define_classpath', '')}
</TestPlan>`,
  [
    defaults,
    headerManager('Identify the load test', [
      ['User-Agent', 'OneConsole-JMeter/1.0 (performance test)'],
      ['Accept-Encoding', 'gzip, deflate'],
    ]),
    setupGroup,
    membersGroup,
    visitorsGroup,
  ],
)}
</hashTree>
</jmeterTestPlan>
`;
  return tidy(plan);
}
