// Made-up sessions for demo mode (DEMO=1 node server.js).
// Nothing here is read from your machine. Times are relative to "now", so the page looks live.
// The company, repos, people and PRs are fictional.

const MIN = 60 * 1000;
// "finished" and "asked" times stay fixed from server start, so Later and Got it keep working
const BOOT = Date.now();
const HOUR = 60 * MIN;

module.exports = function fixture(now = Date.now()) {
  const ago = (ms) => now - ms;
  const iso = (ms) => new Date(now - ms).toISOString();
  const at = (ms) => BOOT - ms;
  const atIso = (ms) => new Date(BOOT - ms).toISOString();
  let n = 0;
  const id = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  const file = (sid, name) => `-Users-you-code-acme-shop/${sid}/subagents/${name}.jsonl`;

  const agent = (sid, type, description, status, updatedAgo, extra = {}) => ({
    id: `a${++n}`, file: file(sid, `agent-a${n}`), type, description, phase: null,
    model: 'claude-sonnet-5-5', effort: 'medium', background: true, status, updated: ago(updatedAgo), now: null, ...extra,
  });
  const tool = (name, detail) => ({ t: iso(5000), kind: 'tool', name, detail });
  const said = (detail, msAgo = 20000) => ({ t: iso(msAgo), kind: 'text', detail });
  const pr = (repo, number, title, state, extra = {}) => ({
    repo, number, url: `https://github.com/${repo}/pull/${number}`, t: iso(HOUR), by: null, title, state, author: 'you', ...extra,
  });
  const session = (o) => ({
    pid: 40000 + n, kind: 'interactive', entrypoint: 'claude-vscode', status: 'idle', waitingFor: null,
    startedAt: ago(3 * HOUR), updated: ago(2 * MIN), statusAt: at(2 * MIN), file: `-Users-you-code-acme-shop/${o.sessionId}.jsonl`,
    firstPrompt: '', now: null, ask: null, model: 'claude-opus-5-5', effort: 'medium',
    agents: [], workflows: [], goals: [], background: [], prs: [], cwd: '/Users/you/code/acme-shop', ...o,
  });

  // 1. A feature team (workflow) in the middle of the build phase
  const s1 = id();
  const wfAgents = [
    agent(s1, 'senior-product', 'product: acceptance criteria', 'done', 52 * MIN, { phase: 'Spec' }),
    agent(s1, 'team-lead', 'lead: split into two tracks', 'done', 44 * MIN, { phase: 'Plan', model: 'claude-opus-5-5' }),
    agent(s1, 'senior-developer', 'dev1: checkout API and tests', 'running', 8000, { phase: 'Build', now: tool('Bash', 'npm test -- checkout') }),
    agent(s1, 'senior-developer', 'dev2: cart page and saved carts', 'running', 21000, { phase: 'Build', now: tool('Edit', 'web/src/cart/SavedCarts.tsx') }),
  ];
  const sess1 = session({
    sessionId: s1, title: 'Saved carts: let shoppers keep a cart for later', status: 'busy', startedAt: ago(70 * MIN), updated: ago(6000),
    now: tool('Workflow', 'feature-team'),
    workflows: [{
      runId: 'wf_7c1d2e90-aa1', name: 'feature-team', description: 'Feature team builds a plan end to end', status: 'running',
      phases: ['Spec', 'Plan', 'Build', 'QA', 'Fix', 'Ship'], args: { goal: 'Saved carts, plan in docs/plans/saved-carts.md' }, logs: [],
      durationMs: null, totalTokens: 412000, startTime: ago(55 * MIN), updated: ago(8000), agents: wfAgents, earlier: null,
    }],
    prs: [pr('acme/shop-web', 482, 'Plan: saved carts', 'merged')],
  });

  // 2. Three helpers fanned out at once
  const s2 = id();
  const sess2 = session({
    sessionId: s2, title: 'Why is search slow on mobile?', status: 'busy', startedAt: ago(25 * MIN), updated: ago(3000),
    now: tool('Agent', 'Explore: find every search query path'),
    agents: [
      agent(s2, 'Explore', 'find every search query path', 'running', 4000, { now: tool('Grep', 'useSearchQuery') }),
      agent(s2, 'web-fetch', 'read the CDN cache docs', 'running', 12000, { now: tool('WebFetch', 'https://docs.example-cdn.com/caching') }),
      agent(s2, 'general-purpose', 'profile the search API in staging', 'running', 30000, { now: tool('Bash', 'k6 run load/search.js') }),
      agent(s2, 'Explore', 'list recent changes to search', 'done', 9 * MIN),
    ],
  });

  // 3. Waiting on CI with a /goal, the watchdog keeps an eye on it
  const s3 = id();
  const goal3 = {
    condition: 'PR #479 has green checks and every review comment resolved', setAt: iso(2 * HOUR), status: 'active',
    checks: [{ t: iso(40 * MIN), met: false, reason: 'Two review threads are still open on api/orders.ts.', judged: '' }],
    turns: [
      { t: iso(40 * MIN), checked: true, deferred: false, background: [], met: false, reason: 'Two review threads are still open on api/orders.ts.', judged: '', hooks: [], errors: [] },
      { t: iso(6 * MIN), checked: false, deferred: true, background: ['Bash: gh pr checks 479 --watch'], met: null, reason: '', judged: '', hooks: [], errors: [] },
    ],
    endedAt: null, prs: [{ repo: 'acme/api', number: 479, url: 'https://github.com/acme/api/pull/479' }],
    turnEnds: 2, checkedTurns: 1, skippedSinceLastCheck: 1, deferredTurns: 1, unexplainedSkips: 0,
    lastCheck: { t: iso(40 * MIN), met: false, reason: 'Two review threads are still open on api/orders.ts.', judged: '' },
    waitingOn: ['Bash: gh pr checks 479 --watch'],
  };
  const sess3 = session({
    sessionId: s3, title: 'Order export: add CSV download', status: 'idle', cwd: '/Users/you/code/acme-api', startedAt: ago(2.5 * HOUR),
    updated: ago(6 * MIN), statusAt: at(6 * MIN), now: said('Pushed the fixes. Waiting for CI on #479 before I resolve the last two threads.', 6 * MIN),
    background: ['Bash: gh pr checks 479 --watch'], goals: [goal3],
    agents: [agent(s3, 'senior-qa', 'QA the export against the criteria', 'done', 50 * MIN)],
    prs: [pr('acme/api', 479, 'Orders: CSV export with date filters', 'open')],
  });

  // 4. A question for you
  const s4 = id();
  const sess4 = session({
    sessionId: s4, title: 'Checkout: retry failed card payments', status: 'waiting', waitingFor: 'input needed', startedAt: ago(90 * MIN),
    updated: ago(4 * MIN), statusAt: at(4 * MIN), now: tool('AskUserQuestion', 'How many times should we retry?'),
    ask: {
      tool: 'AskUserQuestion', t: atIso(4 * MIN),
      context: 'The payment provider returns a "soft decline" for about 3% of cards. Most of them go through on a second try.\nBefore I write the retry job, I need two decisions from you.',
      questions: [
        { header: 'Retries', question: 'How many times should we retry a soft-declined card?', multiSelect: false, options: [
          { label: 'Twice, 10 minutes apart (Recommended)', description: 'Catches most soft declines and the shopper hears back within half an hour.' },
          { label: 'Once, right away', description: 'Simplest. Misses declines that clear after a few minutes.' },
          { label: 'Up to 4 times over a day', description: 'Highest recovery, but the order stays pending for hours.' },
        ] },
        { header: 'Email', question: 'Should the shopper get an email when a retry fails?', multiSelect: false, options: [
          { label: 'Yes, after the last retry (Recommended)', description: 'One email with a link to update the card.' },
          { label: 'No email', description: 'The order page shows the failure.' },
        ] },
      ],
    },
    prs: [pr('acme/shop-web', 477, 'Checkout: show soft-decline message', 'merged')],
  });

  // 5. A plan to approve, from the Claude desktop app
  const s5 = id();
  const sess5 = session({
    sessionId: s5, title: 'Move image uploads to signed URLs', status: 'waiting', waitingFor: 'permission prompt', entrypoint: 'claude-desktop',
    cwd: '/Users/you/code/acme-shop', startedAt: ago(40 * MIN), updated: ago(11 * MIN), statusAt: at(11 * MIN),
    model: 'claude-fable-5-2', now: tool('ExitPlanMode', 'plan'),
    ask: {
      tool: 'ExitPlanMode', t: atIso(11 * MIN), context: 'I read the upload code and the storage bucket policy. Here is the plan.',
      plan: '# Signed URL uploads\n\n1. Add POST /uploads/sign that returns a URL valid for 5 minutes.\n2. The browser uploads straight to the bucket with that URL.\n3. Remove the 20 MB upload route from the API server.\n4. Keep the old route for one release behind a flag, then delete it.\n\nTests: sign endpoint, expired URL, wrong content type.',
    },
  });

  // 6 + 7. Finished, your turn to look
  const s6 = id();
  const sess6 = session({
    sessionId: s6, title: 'Fix flaky login test', updated: ago(3 * MIN), statusAt: at(3 * MIN), startedAt: ago(35 * MIN),
    now: said('Fixed. The test waited for a fixed 500 ms before reading the cookie. It now waits for the login request to finish. Ran it 50 times, all green. PR #484 is open.'),
    prs: [pr('acme/shop-web', 484, 'Tests: wait for login request, not a timer', 'open')],
  });
  const s7 = id();
  const sess7 = session({
    sessionId: s7, title: 'Weekly dependency updates', cwd: '/Users/you/code/acme-api', updated: ago(26 * MIN), statusAt: at(26 * MIN), startedAt: ago(70 * MIN),
    now: said('Updated 14 packages. Two need a decision: the ORM has a major version with a breaking change to migrations, and the date library dropped Node 18. Both are left out of PR #480.'),
    agents: [agent(s7, 'general-purpose', 'read the ORM changelog', 'done', 40 * MIN)],
    prs: [pr('acme/api', 480, 'Deps: weekly updates (14 packages)', 'draft')],
  });

  // 8. A busy solo session
  const s8 = id();
  const sess8 = session({
    sessionId: s8, title: 'Docs: write the webhook guide', status: 'busy', cwd: '/Users/you/code/acme-docs', updated: ago(9000), startedAt: ago(15 * MIN),
    model: 'claude-sonnet-5-5', now: tool('Write', 'docs/webhooks/retries.md'),
  });

  // 9+. Nap room
  const naps = [
    ['Rename the billing service env vars', 26 * HOUR, 'Done. All 9 env vars renamed in the 3 deploy files.'],
    ['Explain the cart pricing rules', 30 * HOUR, 'The discount runs before tax, here is the order of the rules.'],
    ['Sentry: group the timeout errors', 2 * 24 * HOUR, 'Grouped 41 issues into 3.'],
    ['Spike: server-side rendering for product pages', 3 * 24 * HOUR, 'The spike works. Notes are in docs/spikes/ssr.md.'],
  ].map(([title, age, text]) => session({ sessionId: id(), title, updated: ago(age), statusAt: at(age), startedAt: ago(age + HOUR), now: said(text, age) }));

  const sessions = [sess1, sess2, sess8, sess3, sess4, sess5, sess6, sess7, ...naps];

  // Goals tab: the live goal plus one that was met earlier
  const goalSessions = [
    { sessionId: s3, alive: true, file: sess3.file, updated: sess3.updated, title: sess3.title, project: 'acme-api', goals: [goal3] },
    { sessionId: naps[0].sessionId, alive: true, file: naps[0].file, updated: naps[0].updated, title: naps[0].title, project: 'acme-shop', goals: [{
      ...goal3, condition: 'all deploy files use the new env var names and CI is green', status: 'met', setAt: iso(27 * HOUR), endedAt: iso(26 * HOUR),
      checks: [{ t: iso(26 * HOUR), met: true, reason: 'All 9 names are changed and the last CI run passed.', judged: '' }],
      turns: [{ t: iso(26 * HOUR), checked: true, deferred: false, background: [], met: true, reason: 'All 9 names are changed and the last CI run passed.', judged: '', hooks: [], errors: [] }],
      lastCheck: { t: iso(26 * HOUR), met: true, reason: 'All 9 names are changed and the last CI run passed.', judged: '' },
      prs: [{ repo: 'acme/billing', number: 77, url: 'https://github.com/acme/billing/pull/77' }], waitingOn: [], turnEnds: 1, checkedTurns: 1, deferredTurns: 0,
    }] },
  ];

  const watch = { updatedAt: now - 20000, items: [{
    sessionId: s3, sessionName: sess3.title, pid: sess3.pid, sessionStatus: 'idle', goal: goal3.condition, waitingOn: goal3.waitingOn,
    prs: [{ number: 479, title: 'Orders: CSV export with date filters', url: 'https://github.com/acme/api/pull/479', state: 'OPEN', head: '3f9a2c1b',
      pending: ['build', 'e2e'], failed: [], unresolved: 2, checks: 6, reviewersOnHead: ['reviewer-bot'] }],
    action: 'wait', kind: null, reason: '2 checks still running (build, e2e).', message: null, key: null, pending: false, note: '', lastPing: null,
  }] };

  // Transcript drawer: a short made-up history for any file
  const detail = (f) => ({
    file: f, meta: null, prompt: 'Build saved carts from docs/plans/saved-carts.md',
    events: [
      { t: iso(9 * MIN), kind: 'user', detail: 'Build saved carts from docs/plans/saved-carts.md' },
      { t: iso(8 * MIN), kind: 'text', detail: 'I will start with the API. The plan has two endpoints and a nightly cleanup job.' },
      { t: iso(7 * MIN), kind: 'tool', name: 'Read', detail: 'api/src/cart/routes.ts' },
      { t: iso(6 * MIN), kind: 'result', detail: '214 lines' },
      { t: iso(5 * MIN), kind: 'tool', name: 'Edit', detail: 'api/src/cart/routes.ts' },
      { t: iso(2 * MIN), kind: 'tool', name: 'Bash', detail: 'npm test -- checkout' },
      { t: iso(1 * MIN), kind: 'result', detail: 'Tests: 38 passed, 38 total' },
    ],
  });

  return { state: { generatedAt: now, sessions, goalSessions }, watch, detail };
};
