// The operator console plan (console-5-users.jmx).
import { assertion, bp, cdata, headerManager, http, httpDefaults as defaults, ifController, ip, json, leaf, loopOnce, percent, randomController, regex, script, simple, sp, think, tidy, tree, whileController } from './jmx.mjs';

const C = '${CONSOLE_URL}';
const MODE_LOGIN = "${__groovy(!System.getenv('SESSION_COOKIES'))}";
const SIGNED_IN = "${__groovy(vars.get('signed_in') == 'true')}";
const KEEP_GOING = "${__groovy((vars.get('end_ms') as long) > System.currentTimeMillis())}";
// No commas inside a JMeter function argument, or it is split into several arguments.
const HAS_ORG = "${__groovy(vars.get('org_code') != null && vars.get('org_code') != 'NONE')}";
const WILL_LOGOUT = "${__groovy(!System.getenv('SESSION_COOKIES') && vars.get('signed_in') == 'true')}";

// ---- scripts --------------------------------------------------------------------------------------------------
const CHECK_SETTINGS = `
// Refuses to start with settings that could hurt the console or point at the wrong place.
def problems = []
def url = (props.getProperty('console_url') ?: '').trim()
if (!(url ==~ /https?:\\/\\/[^\\/\\s]+/)) {
  problems << "console_url must look like https://console.example.com with no path (got '\${url}')."
}
if (url.startsWith('http://') && !(url ==~ /http:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?/)) {
  problems << 'Plain http is allowed only for localhost.'
}
def users = props.getProperty('users') ?: '5'
if (!(users ==~ /\\d+/) || (users as int) < 1 || (users as int) > 5) {
  problems << "users must be a whole number from 1 to 5 (got '\${users}'). The console is sized for 5 operators at a time."
}
def duration = props.getProperty('duration') ?: '300'
if (!(duration ==~ /\\d+/) || (duration as int) < 10 || (duration as int) > 14400) {
  problems << "duration must be 10 to 14400 seconds (got '\${duration}')."
}
def message = problems ? problems.join(' ') : 'Settings are valid.'
SampleResult.setResponseData(message, 'UTF-8')
SampleResult.setResponseMessage(message)
SampleResult.setSuccessful(problems.isEmpty())
`;

const PICK_OPERATOR = `
// Thread 1 takes the first operator, thread 2 the second, and so on; with one operator all threads share it.
def operators = (props.getProperty('operators') ?: 'operator.full@onengo.local').split(',')*.trim().findAll { it }
vars.put('operator_email', operators[ctx.threadNum % operators.size()])
`;

const BUILD_IDP_FORM = `
// The identity provider's sign-in page posts back every query parameter of the authorize address, plus an email.
// Post-processors run before assertions, so the page is checked here; nothing is posted to any other provider.
vars.put('idp_ok', 'false')
if (!prev.getResponseDataAsString().contains('Demo sign-in')) {
  prev.setSuccessful(false)
  prev.setResponseMessage('This is not the sandbox "Demo sign-in" page. For a console with a real provider, set the SESSION_COOKIES environment variable.')
  return
}
def authorize = vars.get('idp_url')
if (!authorize || authorize == 'NONE' || !authorize.startsWith('http')) {
  prev.setSuccessful(false)
  prev.setResponseMessage('The console did not redirect to an identity provider.')
  return
}
def uri = new URI(authorize)
if (!uri.rawQuery) {
  prev.setSuccessful(false)
  prev.setResponseMessage('The identity provider address has no query string.')
  return
}
vars.put('idp_post_url', uri.scheme + '://' + uri.rawAuthority + uri.rawPath)
vars.put('idp_form', uri.rawQuery + '&email=' + URLEncoder.encode(vars.get('operator_email'), 'UTF-8') + '&decision=allow')
vars.put('idp_ok', 'true')
`;

const REWRITE_CALLBACK = `
// Goes back to the console under test, whatever public address the identity provider was told.
def location = vars.get('callback_location')
if (!location || location == 'NONE') {
  prev.setSuccessful(false)
  prev.setResponseMessage('The identity provider did not redirect back to the console.')
  return
}
def uri = new URI(location)
vars.put('callback_url', vars.get('CONSOLE_URL') + uri.rawPath + (uri.rawQuery ? '?' + uri.rawQuery : ''))
`;

const COOKIE_FROM_ENV = `
// Optional: operator sessions made by hand are passed in the SESSION_COOKIES environment variable
// (comma separated), never as a -J property, so they stay out of jmeter.log.
def raw = System.getenv('SESSION_COOKIES')
if (raw) {
  def cookies = raw.split(',')*.trim().findAll { it }
  vars.put('session_cookie_value', cookies[ctx.threadNum % cookies.size()])
}
`;

const MARK_SIGNED_IN = `
def ok = prev.isSuccessful() && prev.getResponseDataAsString().contains('"authenticated":true')
vars.put('signed_in', ok ? 'true' : 'false')
def seconds = (props.getProperty('duration') ?: '300') as long
vars.put('end_ms', String.valueOf(System.currentTimeMillis() + seconds * 1000L))
if (!ok) {
  prev.setSuccessful(false)
  log.warn('Operator session was not accepted for thread ' + ctx.threadNum + '; this user will not run the workload.')
}
`;

const AUDIT_OFFSET = `
// A random deep page, to exercise OFFSET paging on the activity list.
def total = (vars.get('audit_total') ?: '0') as int
def span = Math.min(total - 50, 5000)
vars.put('audit_offset', span > 0 ? String.valueOf(new Random().nextInt(span)) : '0')
`;

// ---- test plan ------------------------------------------------------------------------------------------------
const cookieHeader = headerManager('Operator session cookie', [
  ['Cookie', '__Host-ngo_operator=${session_cookie_value}'],
  ['Accept', 'application/json'],
]);

const signIn = simple('Sign in (once per user)', [
  ifController('Sign in through the identity provider (skipped when SESSION_COOKIES is set)', MODE_LOGIN, [
    http('AUTH-01 start sign-in', `${C}/op/auth/login?next=%2Fhome`, {
      children: [
        script('PreProcessor', 'Pick this user\'s operator', PICK_OPERATOR),
        regex('Identity provider address', 'idp_url', '(?im)^location:\\s*(\\S+)'),
        assertion('Redirects (302)', 'code', 'equals', '302'),
      ],
    }),
    http('AUTH-02 identity provider page', '${idp_url}', {
      children: [
        assertion('Is 200', 'code', 'equals', '200'),
        assertion('Is the sandbox sign-in page', 'body', 'contains', 'Demo sign-in'),
        script('PostProcessor', 'Build the sign-in form', BUILD_IDP_FORM),
      ],
    }),
    ifController('Only when the sandbox sign-in page was found', "${__groovy(vars.get('idp_ok') == 'true')}", [
      http('AUTH-03 identity provider submit', '${idp_post_url}', {
        method: 'POST',
        body: '${idp_form}',
        children: [
          headerManager('Form post', [['Content-Type', 'application/x-www-form-urlencoded']]),
          regex('Console callback address', 'callback_location', '(?im)^location:\\s*(\\S+)'),
          assertion('Redirects (302)', 'code', 'equals', '302'),
          script('PostProcessor', 'Point the callback at the console under test', REWRITE_CALLBACK),
        ],
      }),
      http('AUTH-04 console callback', '${callback_url}', {
        children: [
          regex('Session cookie', 'session_cookie_value', '(?im)^set-cookie:\\s*__Host-ngo_operator=([^;\\s]+)'),
          assertion('Redirects (302)', 'code', 'equals', '302'),
          assertion('Sign-in was not refused', 'headers', 'notContains', 'refused='),
        ],
      }),
    ]),
  ]),
  http('AUTH-05 session check', `${C}/op/auth/session`, {
    children: [
      cookieHeader,
      script('PreProcessor', 'Use a supplied session, if any', COOKIE_FROM_ENV),
      json('Logout token', 'csrf_token', '$.csrfToken'),
      assertion('Is 200', 'code', 'equals', '200'),
      assertion('Is signed in', 'body', 'contains', '"authenticated":true'),
      script('PostProcessor', 'Start this user\'s clock', MARK_SIGNED_IN),
    ],
  }),
]);

const workload = [
  cookieHeader,
  assertion('Is 200', 'code', 'equals', '200'),
  think,
  http('OP-01 home', `${C}/op/home`),
  http('OP-02 organisation list', `${C}/op/organisations?limit=50&offset=0`, {
    children: [json('Pick an organisation', 'org_code', '$.organisations[*].code', '0')],
  }),
  percent('60% of visits: filter organisations', 60, [
    http('OP-03 organisation search', `${C}/op/organisations?q=\${__RandomString(2,abcdefghilmnoprst)}&status=active&limit=50`),
  ]),
  ifController('An organisation was found', HAS_ORG, [
    http('OP-04 organisation insight', `${C}/op/organisations/\${org_code}/insight`),
    http('OP-05 organisation status', `${C}/op/organisations/status?code=\${org_code}`),
    percent('50% of visits: open sign-in settings', 50, [
      http('OP-06 organisation sign-in settings', `${C}/op/organisations/\${org_code}/sign-in`),
    ]),
  ]),
  http('OP-07 activity first page', `${C}/op/audit?limit=50`, {
    children: [json('Total entries', 'audit_total', '$.total', '1', '0')],
  }),
  percent('50% of visits: deep activity page', 50, [
    http('OP-08 activity deep page', `${C}/op/audit?limit=50&offset=\${audit_offset}`, {
      children: [script('PreProcessor', 'Pick a random offset', AUDIT_OFFSET)],
    }),
  ]),
  percent('30% of visits: security events', 30, [http('OP-09 activity security events', `${C}/op/audit?kind=security&limit=50`)]),
  percent('30% of visits: activity search', 30, [http('OP-10 activity search', `${C}/op/audit?q=sign&limit=50`)]),
  percent('10% of visits: activity export', 10, [http('OP-11 activity export csv', `${C}/op/audit.csv`)]),
  randomController('One of the admin lists', [
    http('OP-12 operators', `${C}/op/operators?limit=50`),
    http('OP-13 close approvals', `${C}/op/approvals`),
    http('OP-14 onboarding requests', `${C}/op/onboarding?limit=50`),
    http('OP-15 operator invitations', `${C}/op/operator-invitations`),
    http('OP-16 tags', `${C}/op/tags`),
  ]),
  percent('20% of visits: open a page', 20, [
    http('OP-17 console page (static)', `${C}/home`, { children: [headerManager('Ask for HTML', [['Accept', 'text/html']])] }),
  ]),
];

const mainGroup = tree(
  `<ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="Console operators (at most 5)" enabled="true">
${sp('ThreadGroup.on_sample_error', 'continue')}
${loopOnce}
${sp('ThreadGroup.num_threads', '${__P(users,5)}')}
${sp('ThreadGroup.ramp_time', '${__P(rampup,30)}')}
${bp('ThreadGroup.scheduler', false)}
${sp('ThreadGroup.duration', '')}
${sp('ThreadGroup.delay', '')}
${bp('ThreadGroup.same_user_on_next_iteration', true)}
</ThreadGroup>`,
  [
    signIn,
    ifController('Signed in', SIGNED_IN, [
      whileController('Work until this user\'s time is up', KEEP_GOING, workload),
      ifController('Sign out (not for supplied sessions)', WILL_LOGOUT, [
        http('AUTH-06 sign out', `${C}/op/auth/logout`, {
          method: 'POST',
          children: [
            headerManager('Logout headers', [
              ['Cookie', '__Host-ngo_operator=${session_cookie_value}'],
              ['X-CSRF-Token', '${csrf_token}'],
              // With no body JMeter would send a form content type, which the server refuses with 415. Plain text is accepted.
              ['Content-Type', 'text/plain'],
            ]),
            assertion('Is 204', 'code', 'equals', '204'),
          ],
        }),
      ]),
    ]),
  ],
);

const setupGroup = tree(
  `<SetupThreadGroup guiclass="SetupThreadGroupGui" testclass="SetupThreadGroup" testname="setUp: check settings, wake the console" enabled="true">
${sp('ThreadGroup.on_sample_error', 'stoptest')}
${loopOnce}
${sp('ThreadGroup.num_threads', '1')}
${sp('ThreadGroup.ramp_time', '1')}
${bp('ThreadGroup.scheduler', false)}
${sp('ThreadGroup.duration', '')}
${sp('ThreadGroup.delay', '')}
${bp('ThreadGroup.same_user_on_next_iteration', true)}
</SetupThreadGroup>`,
  [
    leaf(`<JSR223Sampler guiclass="TestBeanGUI" testclass="JSR223Sampler" testname="SETUP-01 check settings" enabled="true">
${sp('cacheKey', 'true')}
${sp('filename', '')}
${sp('parameters', '')}
<stringProp name="script">${cdata(CHECK_SETTINGS.trim())}</stringProp>
${sp('scriptLanguage', 'groovy')}
</JSR223Sampler>`),
    http('SETUP-02 console health (cold start)', `${C}/health`, {
      response: '90000',
      children: [assertion('Is 200', 'code', 'equals', '200'), assertion('Says ok', 'body', 'contains', '"status":"ok"')],
    }),
  ],
);


export function consolePlan() {
  const plan = `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3">
<hashTree>
${tree(
  `<TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="One Console: operator console, at most 5 users" enabled="true">
${sp('TestPlan.comments', 'Read-only workload for the operator console. Settings come from -J properties: console_url (required), users (1-5, default 5), rampup (seconds, default 30), duration (seconds each user works after signing in, default 300), think_ms and think_var_ms (pauses), operators (comma-separated operator emails). Sign-in uses the sandbox identity provider; for a real one, set the SESSION_COOKIES environment variable instead.')}
${bp('TestPlan.functional_mode', false)}
${bp('TestPlan.tearDown_on_shutdown', true)}
${bp('TestPlan.serialize_threadgroups', false)}
<elementProp name="TestPlan.user_defined_variables" elementType="Arguments" guiclass="ArgumentsPanel" testclass="Arguments" testname="User Defined Variables" enabled="true">
<collectionProp name="Arguments.arguments">
<elementProp name="CONSOLE_URL" elementType="Argument">
${sp('Argument.name', 'CONSOLE_URL')}
${sp('Argument.value', '${__P(console_url)}')}
${sp('Argument.metadata', '=')}
</elementProp>
</collectionProp>
</elementProp>
${sp('TestPlan.user_define_classpath', '')}
</TestPlan>`,
  [
    defaults,
    headerManager('Identify the load test', [['User-Agent', 'OneConsole-JMeter/1.0 (performance test)']]),
    setupGroup,
    mainGroup,
  ],
)}
</hashTree>
</jmeterTestPlan>
`;
  return tidy(plan);
}
