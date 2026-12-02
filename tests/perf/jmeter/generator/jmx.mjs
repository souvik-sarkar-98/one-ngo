// Building blocks for the JMeter plans in this folder. The .jmx files are generated from these; edit here, then run
// `node tests/perf/jmeter/generator/generate.mjs`. Hand-editing a .jmx will be overwritten.

export const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const cdata = (s) => `<![CDATA[${s}]]>`;
export const sp = (name, value) => `<stringProp name="${name}">${esc(value)}</stringProp>`;
export const bp = (name, value) => `<boolProp name="${name}">${value}</boolProp>`;
export const ip = (name, value) => `<intProp name="${name}">${value}</intProp>`;
export const leaf = (xml) => `${xml}\n<hashTree/>`;
export const tree = (open, children = []) => `${open}\n<hashTree>\n${children.join('\n')}\n</hashTree>`;

// ---- assertions, extractors, scripts --------------------------------------------------------------------------
export const FIELD = { code: 'Assertion.response_code', body: 'Assertion.response_data', headers: 'Assertion.response_headers' };
export const TYPE = { contains: 2, notContains: 6, equals: 8 };
export const assertion = (name, field, type, ...patterns) =>
  leaf(`<ResponseAssertion guiclass="AssertionGui" testclass="ResponseAssertion" testname="${esc(name)}" enabled="true">
<collectionProp name="Asserion.test_strings">
${patterns.map((p, i) => sp(String(1000 + i), p)).join('\n')}
</collectionProp>
${sp('Assertion.custom_message', '')}
${sp('Assertion.test_field', FIELD[field])}
${bp('Assertion.assume_success', false)}
${ip('Assertion.test_type', TYPE[type])}
</ResponseAssertion>`);

export const regex = (name, ref, expression, { headers = true } = {}) =>
  leaf(`<RegexExtractor guiclass="RegexExtractorGui" testclass="RegexExtractor" testname="${esc(name)}" enabled="true">
${sp('RegexExtractor.useHeaders', headers ? 'true' : 'false')}
${sp('RegexExtractor.refname', ref)}
${sp('RegexExtractor.regex', expression)}
${sp('RegexExtractor.template', '$1$')}
${sp('RegexExtractor.default', 'NONE')}
${sp('RegexExtractor.match_number', '1')}
</RegexExtractor>`);

export const json = (name, ref, path, match = '1', fallback = 'NONE') =>
  leaf(`<JSONPostProcessor guiclass="JSONPostProcessorGui" testclass="JSONPostProcessor" testname="${esc(name)}" enabled="true">
${sp('JSONPostProcessor.referenceNames', ref)}
${sp('JSONPostProcessor.jsonPathExprs', path)}
${sp('JSONPostProcessor.match_numbers', match)}
${sp('JSONPostProcessor.defaultValues', fallback)}
</JSONPostProcessor>`);

export const script = (kind, name, code) =>
  leaf(`<JSR223${kind} guiclass="TestBeanGUI" testclass="JSR223${kind}" testname="${esc(name)}" enabled="true">
${sp('cacheKey', 'true')}
${sp('filename', '')}
${sp('parameters', '')}
<stringProp name="script">${cdata(code.trim())}</stringProp>
${sp('scriptLanguage', 'groovy')}
</JSR223${kind}>`);

export const headerManager = (name, headers) =>
  leaf(`<HeaderManager guiclass="HeaderPanel" testclass="HeaderManager" testname="${esc(name)}" enabled="true">
<collectionProp name="HeaderManager.headers">
${headers.map(([n, v]) => `<elementProp name="" elementType="Header">\n${sp('Header.name', n)}\n${sp('Header.value', v)}\n</elementProp>`).join('\n')}
</collectionProp>
</HeaderManager>`);

// ---- samplers and controllers ---------------------------------------------------------------------------------
export function http(name, path, { method = 'GET', body, children = [], connect = '', response = '' } = {}) {
  const args = body === undefined
    ? '<collectionProp name="Arguments.arguments"/>'
    : `<collectionProp name="Arguments.arguments">
<elementProp name="" elementType="HTTPArgument">
${bp('HTTPArgument.always_encode', false)}
${sp('Argument.value', body)}
${sp('Argument.metadata', '=')}
</elementProp>
</collectionProp>`;
  return tree(
    `<HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="${esc(name)}" enabled="true">
${body === undefined ? '' : bp('HTTPSampler.postBodyRaw', true)}
<elementProp name="HTTPsampler.Arguments" elementType="Arguments" guiclass="HTTPArgumentsPanel" testclass="Arguments" enabled="true">
${args}
</elementProp>
${sp('HTTPSampler.domain', '')}
${sp('HTTPSampler.port', '')}
${sp('HTTPSampler.protocol', '')}
${sp('HTTPSampler.contentEncoding', '')}
${sp('HTTPSampler.path', path)}
${sp('HTTPSampler.method', method)}
${bp('HTTPSampler.follow_redirects', false)}
${bp('HTTPSampler.auto_redirects', false)}
${bp('HTTPSampler.use_keepalive', true)}
${bp('HTTPSampler.DO_MULTIPART_POST', false)}
${sp('HTTPSampler.embedded_url_re', '')}
${sp('HTTPSampler.connect_timeout', connect)}
${sp('HTTPSampler.response_timeout', response)}
</HTTPSamplerProxy>`,
    children,
  );
}

export const ifController = (name, condition, children) =>
  tree(
    `<IfController guiclass="IfControllerPanel" testclass="IfController" testname="${esc(name)}" enabled="true">
${sp('IfController.condition', condition)}
${bp('IfController.evaluateAll', false)}
${bp('IfController.useExpression', true)}
</IfController>`,
    children,
  );

export const whileController = (name, condition, children) =>
  tree(
    `<WhileController guiclass="WhileControllerGui" testclass="WhileController" testname="${esc(name)}" enabled="true">
${sp('WhileController.condition', condition)}
</WhileController>`,
    children,
  );

export const simple = (name, children) =>
  tree(`<GenericController guiclass="LogicControllerGui" testclass="GenericController" testname="${esc(name)}" enabled="true"/>`, children);

export const randomController = (name, children) =>
  tree(
    `<RandomController guiclass="RandomControlGui" testclass="RandomController" testname="${esc(name)}" enabled="true">
${ip('InterleaveControl.style', 1)}
</RandomController>`,
    children,
  );

export const percent = (name, pct, children) =>
  tree(
    `<ThroughputController guiclass="ThroughputControllerGui" testclass="ThroughputController" testname="${esc(name)}" enabled="true">
${ip('ThroughputController.style', 1)}
${bp('ThroughputController.perThread', true)}
${ip('ThroughputController.maxThroughput', 1)}
<FloatProperty>
<name>ThroughputController.percentThroughput</name>
<value>${pct}.0</value>
<savedValue>0.0</savedValue>
</FloatProperty>
</ThroughputController>`,
    children,
  );

export const think = leaf(`<UniformRandomTimer guiclass="UniformRandomTimerGui" testclass="UniformRandomTimer" testname="Think time (think_ms plus up to think_var_ms)" enabled="true">
${sp('ConstantTimer.delay', '${__P(think_ms,3000)}')}
${sp('RandomTimer.range', '${__P(think_var_ms,4000)}')}
</UniformRandomTimer>`);

export const loopOnce = `<elementProp name="ThreadGroup.main_controller" elementType="LoopController" guiclass="LoopControlPanel" testclass="LoopController" testname="Loop Controller" enabled="true">
${bp('LoopController.continue_forever', false)}
${sp('LoopController.loops', '1')}
</elementProp>`;


export const httpDefaults = leaf(`<ConfigTestElement guiclass="HttpDefaultsGui" testclass="ConfigTestElement" testname="HTTP Request Defaults (timeouts)" enabled="true">
<elementProp name="HTTPsampler.Arguments" elementType="Arguments" guiclass="HTTPArgumentsPanel" testclass="Arguments" testname="User Defined Variables" enabled="true">
<collectionProp name="Arguments.arguments"/>
</elementProp>
${sp('HTTPSampler.domain', '')}
${sp('HTTPSampler.port', '')}
${sp('HTTPSampler.protocol', '')}
${sp('HTTPSampler.contentEncoding', '')}
${sp('HTTPSampler.path', '')}
${sp('HTTPSampler.implementation', 'HttpClient4')}
${sp('HTTPSampler.concurrentPool', '6')}
${sp('HTTPSampler.connect_timeout', '15000')}
${sp('HTTPSampler.response_timeout', '60000')}
</ConfigTestElement>`);

/** Indents the XML. Text inside CDATA (the Groovy scripts) is left exactly as written. */
export function tidy(plan) {
  let depth = 0;
  let inCdata = false;
  const out = [];
  for (const line of plan.split('\n')) {
    if (inCdata) {
      out.push(line);
      if (line.includes(']]>')) inCdata = false;
      continue;
    }
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith('</')) depth -= 1;
    out.push('  '.repeat(Math.max(depth, 0)) + t);
    if (t.includes('<![CDATA[') && !t.includes(']]>')) inCdata = true;
    const opens = /^<[^/!?][^>]*[^/]>$/.test(t) && !/<\/[^>]+>$/.test(t);
    if (opens) depth += 1;
  }
  return out.join('\n') + '\n';
}
