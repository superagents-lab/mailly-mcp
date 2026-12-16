// Runs the built Worker (dist/worker.js) in Miniflare against a stub Mailly API bound as MAILLY_API.
// End-to-end coverage against the real API lives in the Mailly server repo, which runs both Workers together.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';

const ORIGIN = 'http://mcp.localhost';
// Stub credentials: an API key, and an OAuth token whose grant lacks mail:send and workspace:manage.
const IDENTITIES = {
  'Bearer good-key': { email: 'owner@example.com', credential_type: 'api_key', scopes: ['mail:read', 'mail:draft', 'mail:send', 'workspace:manage'], client_id: null },
  'Bearer draft-token': { email: 'owner@example.com', credential_type: 'oauth', scopes: ['mail:read', 'mail:draft', 'not-a-scope'], client_id: 'client-1' },
};

async function worker(t, { apps = false, outbound, api } = {}) {
  const calls = [];
  const mf = new Miniflare({
    modules: true, scriptPath: new URL('../dist/worker.js', import.meta.url).pathname,
    compatibilityDate: '2026-04-01', compatibilityFlags: ['nodejs_compat'],
    bindings: { MCP_APPS: apps ? '1' : '0', MAILLY_API_URL: 'http://api.localhost' },
    serviceBindings: {
      MAILLY_API: async (request) => {
        const url = new URL(request.url);
        calls.push({ method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: request.headers.get('authorization') });
        if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(request.method) && request.body) Object.defineProperty(calls.at(-1), 'body', { value: await request.json(), enumerable: false });
        if (url.pathname === '/.well-known/oauth-authorization-server/api/auth') return Response.json({ issuer: 'http://api.localhost/api/auth' });
        const identity = IDENTITIES[request.headers.get('authorization')];
        if (!identity) return Response.json({ success: false, error: 'Invalid API key' }, { status: 401 });
        if (url.pathname === '/me') return Response.json({ success: true, ...identity });
        const stubbed = api?.(url, request);
        if (stubbed) return stubbed;
        if (url.pathname === '/balance') return Response.json({ success: true, balance: 5 });
        if (url.pathname === '/mail-drafts') return Response.json({ success: true, drafts: [{ id: 'd1', text: 'Hi', revision: 1, review_url: 'https://mailly.site/review#secret', review_expires_at: 1 }] });
        return Response.json({ success: true });
      },
    },
    outboundService: (request) => {
      if (outbound) return outbound(request);
      throw new Error(`External network calls are forbidden in tests: ${request.url}`);
    },
  });
  t.after(() => mf.dispose());
  return { mf, calls };
}

function rpcClient(mf, headers) {
  let id = 0;
  return async (method, params = {}) => {
    const response = await mf.dispatchFetch(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const payload = text.startsWith('{') ? text : text.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5)).at(-1);
    const message = JSON.parse(payload);
    assert.ok(!message.error, JSON.stringify(message.error));
    return message.result;
  };
}

test('without a credential: the OAuth challenge points at this server\'s metadata, before any API call', async (t) => {
  const { mf, calls } = await worker(t);
  const response = await mf.dispatchFetch(`${ORIGIN}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('WWW-Authenticate'), 'Bearer resource_metadata="http://mcp.localhost/.well-known/oauth-protected-resource/mcp", scope="mail:read mail:draft mail:send workspace:manage offline_access"');
  assert.equal((await mf.dispatchFetch(`${ORIGIN}/other`)).status, 404);
  assert.equal(calls.length, 0);

  for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
    const prm = await mf.dispatchFetch(`${ORIGIN}${path}`);
    assert.equal(prm.headers.get('Access-Control-Allow-Origin'), '*');
    assert.deepEqual(await prm.json(), {
      resource: 'http://mcp.localhost/mcp', authorization_servers: ['http://api.localhost/api/auth'],
      scopes_supported: ['mail:read', 'mail:draft', 'mail:send', 'workspace:manage', 'offline_access'], bearer_methods_supported: ['header'],
      resource_name: 'Mailly', resource_documentation: 'https://mailly.site/docs/clients',
    });
  }
  const asMeta = await mf.dispatchFetch(`${ORIGIN}/.well-known/oauth-authorization-server`);
  assert.equal((await asMeta.json()).issuer, 'http://api.localhost/api/auth');

  const rejected = await mf.dispatchFetch(`${ORIGIN}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer expired' }, body: '{}' });
  assert.equal(rejected.status, 401);
  assert.match(rejected.headers.get('WWW-Authenticate'), /^Bearer error="invalid_token", resource_metadata=/);
});

test('an API key gets every tool, and each call reaches the API with that key', async (t) => {
  const { mf, calls } = await worker(t);
  const rpc = rpcClient(mf, { Authorization: 'Bearer good-key' });
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  assert.equal(init.serverInfo.name, 'mailly');
  const tools = (await rpc('tools/list')).tools;
  const names = tools.map((tool) => tool.name);
  for (const name of ['mailly_list_threads', 'mailly_save_draft', 'mailly_approve_draft', 'mailly_send_email', 'mailly_manage_workflow', 'mailly_wait_for_mail']) assert.ok(names.includes(name), name);
  for (const tool of tools) {
    assert.ok(tool.title, `${tool.name} has a title`);
    for (const hint of ['readOnlyHint', 'destructiveHint', 'openWorldHint']) {
      assert.equal(typeof tool.annotations?.[hint], 'boolean', `${tool.name} explicitly declares ${hint}`);
    }
    assert.equal(tool.annotations.title, tool.title, `${tool.name} mirrors its title in annotations`);
    assert.ok(tool.name.length <= 64, tool.name);
  }
  assert.ok(!names.some((name) => name.startsWith('mailly_client_') || name === 'mailly_open'), 'app-only tools stay off without MCP Apps');

  const account = await rpc('tools/call', { name: 'mailly_account', arguments: {} });
  assert.equal(account.structuredContent.balance, 5);
  assert.deepEqual(calls.at(-1), { method: 'GET', path: '/balance', query: {}, auth: 'Bearer good-key' });
  assert.equal(account.structuredContent.email, 'owner@example.com');
  const drafts = await rpc('tools/call', { name: 'mailly_list_drafts', arguments: { thread_id: 't' } });
  assert.equal(drafts.structuredContent.drafts[0].review_url, 'https://mailly.site/review#secret');
  await rpc('tools/call', { name: 'mailly_list_threads', arguments: { unread: true, limit: 5 } });
  assert.deepEqual(calls.at(-1).query, { unread: 'true', limit: '5' });
});

test('an OAuth grant narrows the tool set, passes the token through and withholds review links without send', async (t) => {
  const { mf, calls } = await worker(t);
  const rpc = rpcClient(mf, { Authorization: 'Bearer draft-token' });
  const names = (await rpc('tools/list')).tools.map((tool) => tool.name);
  assert.ok(names.includes('mailly_save_draft'));
  for (const name of ['mailly_approve_draft', 'mailly_send_email', 'mailly_manage_workflow']) assert.ok(!names.includes(name), name);
  const account = await rpc('tools/call', { name: 'mailly_account', arguments: {} });
  assert.equal(account.structuredContent.email, 'owner@example.com');
  assert.deepEqual(account.structuredContent.scopes, ['mail:read', 'mail:draft']);
  assert.ok(calls.every((call) => call.auth === 'Bearer draft-token'), 'the token reaches the API unchanged');
  const drafts = await rpc('tools/call', { name: 'mailly_list_drafts', arguments: { thread_id: 't' } });
  assert.equal(drafts.structuredContent.drafts[0].review_url, undefined);
});

test('MCP Apps on: only the thread and draft cards are served, with Claude\'s sandbox domain', async (t) => {
  const { mf } = await worker(t, { apps: true });
  const rpc = rpcClient(mf, { Authorization: 'Bearer good-key' });
  const resources = (await rpc('resources/list')).resources.map((resource) => resource.uri).sort();
  assert.deepEqual(resources, ['ui://mailly/draft-card', 'ui://mailly/thread-card'], 'only the two inline cards; no fullscreen workspace');
  const card = await rpc('resources/read', { uri: 'ui://mailly/thread-card' });
  assert.match(card.contents[0].text, /data-surface="mail"/);
  const domain = createHash('sha256').update('http://mcp.localhost/mcp').digest('hex').slice(0, 32);
  assert.equal(card.contents[0]._meta.ui.domain, `${domain}.claudemcpcontent.com`, 'Claude sandbox origin derives from the server URL');
  const names = (await rpc('tools/list')).tools.map((tool) => tool.name);
  assert.ok(!names.some((name) => name.startsWith('mailly_client_') || name === 'mailly_open' || name === 'mailly_browse'), 'no workspace or catch-all tools');
  assert.ok(names.includes('mailly_read_thread'));
});

test('send attachments: url files are downloaded through allowed redirects, base64 passes through, private hosts are refused', async (t) => {
  const fetched = [];
  const { mf, calls } = await worker(t, {
    outbound: (request) => {
      fetched.push(request.url);
      if (request.url === 'https://files.example.com/old') return new Response(null, { status: 302, headers: { Location: '/report.pdf' } });
      if (request.url === 'https://files.example.com/report.pdf') return new Response('%PDF-1', { headers: { 'Content-Type': 'application/pdf' } });
      if (request.url === 'https://files.example.com/bounce') return new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/secret' } });
      return new Response('missing', { status: 404 });
    },
  });
  const rpc = rpcClient(mf, { Authorization: 'Bearer good-key' });
  const base = { dry_run: true, confirmed: false, from_email: 'me@example.com', to: ['you@example.com'], subject: 'Report', email_type: 'transactional' };
  const sent = await rpc('tools/call', { name: 'mailly_send_email', arguments: {
    ...base, html: '<p>Logo <img src="cid:logo"></p>',
    attachments: [{ url: 'https://files.example.com/old' }, { content_base64: 'iVBORw==', filename: 'logo.png', mime_type: 'image/png', content_id: 'logo' }],
  } });
  assert.ok(!sent.isError, JSON.stringify(sent.content));
  assert.equal(calls.at(-1).path, '/send-email');
  assert.deepEqual(calls.at(-1).body.attachments, [
    { filename: 'report.pdf', mimeType: 'application/pdf', contentBase64: Buffer.from('%PDF-1').toString('base64') },
    { filename: 'logo.png', mimeType: 'image/png', contentBase64: 'iVBORw==', contentId: 'logo' },
  ]);

  const sends = () => calls.filter((call) => call.path === '/send-email').length;
  const before = sends();
  for (const [url, message] of [['http://169.254.169.254/latest', /public http\(s\) address/], ['https://files.example.com/bounce', /redirects to an address that is not allowed/], ['https://files.example.com/gone', /HTTP 404/]]) {
    const refused = await rpc('tools/call', { name: 'mailly_send_email', arguments: { ...base, text: 'Hi', attachments: [{ url }] } });
    assert.ok(refused.isError);
    assert.match(refused.content[0].text, message);
  }
  assert.equal(sends(), before, 'nothing is sent when an attachment cannot be fetched');
  assert.ok(!fetched.some((url) => url.includes('127.0.0.1') || url.includes('169.254')), 'private addresses are never requested');

  const forward = await rpc('tools/call', { name: 'mailly_forward_message', arguments: {
    message_id: 'm1', to: 'you@example.com', idempotency_key: 'forward-1', confirmed: true, attachments: [{ content_base64: 'aGk=', filename: 'note.txt' }],
  } });
  assert.ok(!forward.isError, JSON.stringify(forward.content));
  assert.deepEqual(calls.at(-1).body.attachments, [{ filename: 'note.txt', mimeType: 'application/octet-stream', contentBase64: 'aGk=' }]);
});

test('inbound webhook delivery settings map to the API fields, and deliveries can be listed and resent', async (t) => {
  const { mf, calls } = await worker(t);
  const rpc = rpcClient(mf, { Authorization: 'Bearer good-key' });
  await rpc('tools/call', { name: 'mailly_save_inbox_webhook_endpoint', arguments: {
    mode: 'create', address_id: 'adr_1', url: 'https://example.com/hook', confirmed: true,
    headers: [{ name: 'Authorization', value: 'Bearer x' }], payload_mode: 'template', template: '{"text": "{{subject}}"}',
    body_max_chars: 2000, filters: { from_exclude: ['noreply@'], skip_automated: true }, max_per_minute: 5, batch_window_seconds: 60, max_attempts: 3,
  } });
  assert.deepEqual(calls.at(-1).body, {
    addressId: 'adr_1', url: 'https://example.com/hook',
    headers: [{ name: 'Authorization', value: 'Bearer x' }], payloadMode: 'template', template: '{"text": "{{subject}}"}',
    bodyMaxChars: 2000, filters: { fromExclude: ['noreply@'], skipAutomated: true }, maxPerMinute: 5, batchWindowSeconds: 60, maxAttempts: 3,
  });

  await rpc('tools/call', { name: 'mailly_list_inbox_webhook_deliveries', arguments: { endpoint_id: 'default', status: 'failed', limit: 10 } });
  assert.deepEqual(calls.at(-1), { method: 'GET', path: '/inbox/webhook/deliveries', query: { endpoint_id: 'default', status: 'failed', limit: '10' }, auth: 'Bearer good-key' });
  await rpc('tools/call', { name: 'mailly_redeliver_inbox_webhook', arguments: { delivery_id: 'iwd_1', confirmed: true } });
  assert.equal(calls.at(-1).path, '/inbox/webhook/deliveries/iwd_1/redeliver');
});

test('auto-forwarding rules map to the API fields, and destinations, removal and deliveries reach their routes', async (t) => {
  const { mf, calls } = await worker(t);
  const rpc = rpcClient(mf, { Authorization: 'Bearer good-key' });
  await rpc('tools/call', { name: 'mailly_save_forwarding_rule', arguments: {
    mode: 'create', address_id: 'adr_1', to: ['me@example.com'], filters: { subject_include: ['invoice'] }, include_lists: true, confirmed: true,
  } });
  assert.deepEqual([calls.at(-1).method, calls.at(-1).path, calls.at(-1).auth], ['POST', '/inbox/forwarding/rules', 'Bearer good-key']);
  assert.deepEqual(calls.at(-1).body, { address_id: 'adr_1', to: ['me@example.com'], filters: { subjectInclude: ['invoice'] }, include_lists: true });
  await rpc('tools/call', { name: 'mailly_save_forwarding_rule', arguments: { mode: 'update', rule_id: 'frule_1', enabled: false, filters: null, confirmed: true } });
  assert.deepEqual([calls.at(-1).method, calls.at(-1).path, calls.at(-1).body], ['PATCH', '/inbox/forwarding/rules/frule_1', { filters: null, enabled: false }]);

  const both = await rpc('tools/call', { name: 'mailly_remove_forwarding', arguments: { rule_id: 'frule_1', destination_id: 'fdst_1', confirmed: true } });
  assert.ok(both.isError, 'exactly one target');
  await rpc('tools/call', { name: 'mailly_remove_forwarding', arguments: { destination_id: 'fdst_1', confirmed: true } });
  assert.deepEqual([calls.at(-1).method, calls.at(-1).path], ['DELETE', '/inbox/forwarding/destinations/fdst_1']);
  await rpc('tools/call', { name: 'mailly_add_forwarding_destination', arguments: { destination_id: 'fdst_1', confirmed: true } });
  assert.equal(calls.at(-1).path, '/inbox/forwarding/destinations/fdst_1/resend-verification');
  await rpc('tools/call', { name: 'mailly_list_forwarding_deliveries', arguments: { status: 'failed', limit: 10 } });
  assert.deepEqual(calls.at(-1).query, { status: 'failed', limit: '10' });
  await rpc('tools/call', { name: 'mailly_retry_forwarding_delivery', arguments: { delivery_id: 'fdel_1', confirmed: true } });
  assert.equal(calls.at(-1).path, '/inbox/forwarding/deliveries/fdel_1/retry');
});

test('blocking a sender posts it, and unblocking resolves the sender to its id', async (t) => {
  const { mf, calls } = await worker(t, { api: (url, request) => url.pathname === '/inbox/blocked-senders' && request.method === 'GET'
    ? Response.json({ success: true, blocked_senders: [{ id: 'blk_1', sender: 'example.com', kind: 'domain', created_at: 1 }] })
    : null });
  const rpc = rpcClient(mf, { Authorization: 'Bearer good-key' });
  await rpc('tools/call', { name: 'mailly_block_sender', arguments: { sender: 'spam@example.com', confirmed: true } });
  assert.deepEqual([calls.at(-1).method, calls.at(-1).path, calls.at(-1).body], ['POST', '/inbox/blocked-senders', { sender: 'spam@example.com' }]);
  await rpc('tools/call', { name: 'mailly_unblock_sender', arguments: { sender: '@Example.com', confirmed: true } });
  assert.deepEqual([calls.at(-1).method, calls.at(-1).path], ['DELETE', '/inbox/blocked-senders/blk_1']);
  const missing = await rpc('tools/call', { name: 'mailly_unblock_sender', arguments: { sender: 'other.com', confirmed: true } });
  assert.ok(missing.isError, 'unknown sender is an error');
});

test('webhook tests never send saved header values to an unsaved url', async (t) => {
  const { mf, calls } = await worker(t, { api: (url) => url.pathname === '/inbox/webhook/endpoints/whk_1'
    ? Response.json({ success: true, endpoint: { id: 'whk_1', url: 'https://example.com/hook', headers: [{ name: 'Authorization', valueHint: '••••' }] } })
    : null });
  const rpc = rpcClient(mf, { Authorization: 'Bearer good-key' });
  const test = (args) => rpc('tools/call', { name: 'mailly_test_inbox_webhook', arguments: { endpoint_id: 'whk_1', confirmed: true, ...args } });
  const tests = () => calls.filter((call) => call.path === '/inbox/webhook/endpoints/whk_1/test').length;

  for (const args of [{ url: 'https://other.example/hook' }, { url: 'https://other.example/hook', headers: [{ name: 'Authorization' }] }]) {
    const refused = await test(args);
    assert.ok(refused.isError);
    assert.match(refused.content[0].text, /only sent to the saved url/);
  }
  assert.equal(tests(), 0);

  for (const args of [{}, { url: 'https://example.com/hook' }, { url: 'https://other.example/hook', headers: [{ name: 'Authorization', value: 'Bearer new' }] }]) {
    assert.ok(!(await test(args)).isError);
  }
  assert.equal(tests(), 3);
});

test('cc, bcc and reply all map to the API for sends, forwards, drafts and agent approvals', async (t) => {
  const { mf, calls } = await worker(t, { api: (url, request) => {
    if (url.pathname === '/mail-drafts' && request.method === 'POST') return Response.json({ success: true, draft: { id: 'd2', thread_id: 't1', revision: 1, cc: ['jane@example.com'] } });
    if (url.pathname === '/inbox/threads/t1') return Response.json({ success: true, thread_id: 't1', messages: [] });
    return null;
  } });
  const rpc = rpcClient(mf, { Authorization: 'Bearer good-key' });
  const base = { dry_run: true, confirmed: false, from_email: 'me@example.com', to: ['you@example.com'], subject: 'Report', text: 'Hi' };

  const sent = await rpc('tools/call', { name: 'mailly_send_email', arguments: { ...base, email_type: 'transactional', cc: ['a@example.com', 'b@example.com'], bcc: ['c@example.com'] } });
  assert.ok(!sent.isError, JSON.stringify(sent.content));
  assert.equal(calls.at(-1).body.cc, 'a@example.com, b@example.com');
  assert.equal(calls.at(-1).body.bcc, 'c@example.com');
  const sends = () => calls.filter((call) => call.path === '/send-email').length;
  const before = sends();
  const marketing = await rpc('tools/call', { name: 'mailly_send_email', arguments: { ...base, email_type: 'marketing', topic: 'news', recipient_reason: 'subscribed', cc: ['a@example.com'] } });
  assert.ok(marketing.isError);
  assert.match(marketing.content[0].text, /only allowed for transactional/);
  assert.equal(sends(), before, 'nothing is sent when cc is not allowed');

  await rpc('tools/call', { name: 'mailly_forward_message', arguments: { message_id: 'm1', to: 'you@example.com', cc: ['lead@example.com'], bcc: ['audit@example.com'], idempotency_key: 'forward-cc-1', confirmed: true } });
  assert.deepEqual([calls.at(-1).body.cc, calls.at(-1).body.bcc], [['lead@example.com'], ['audit@example.com']]);

  const draft = await rpc('tools/call', { name: 'mailly_save_draft', arguments: { anchor_email_id: 'e1', text: 'Hi all', idempotency_key: 'draft-cc-1', reply_all: true, cc: ['dan@example.com'] } });
  assert.ok(!draft.isError, JSON.stringify(draft.content));
  const saved = calls.find((call) => call.path === '/mail-drafts' && call.method === 'POST');
  assert.deepEqual(saved.body, { anchor_email_id: 'e1', text: 'Hi all', idempotency_key: 'draft-cc-1', reply_all: true, cc: ['dan@example.com'] });

  await rpc('tools/call', { name: 'mailly_review_agent_draft', arguments: { run_id: 'run-1', decision: 'approve', text: 'Hi', cc: [], confirmed: true } });
  assert.deepEqual(calls.at(-1).body, { text: 'Hi', cc: [] });
  await rpc('tools/call', { name: 'mailly_review_agent_draft', arguments: { run_id: 'run-1', decision: 'approve', text: 'Hi', confirmed: true } });
  assert.deepEqual(calls.at(-1).body, { text: 'Hi' });
});

test('MCP events: email.received polls and streams the wait API, with ids, sender and subject but no body', async (t) => {
  const mail = { id: 'm1', thread_id: 't1', to_address: 'support@mailly.site', from_address: 'ana@example.com', from_name: 'Ana', subject: 'Order', snippet: 'body text', received_at: 1765843200, folder: 'inbox', attachments: [{}] };
  let waits = 0;
  const { mf, calls } = await worker(t, {
    api: async (url) => {
      if (url.pathname !== '/inbox/messages/wait') return null;
      waits += 1;
      if (url.searchParams.get('address') === 'missing@mailly.site') return Response.json({ success: false, error: 'Inbox address not found in this workspace' }, { status: 404 });
      if (Number(url.searchParams.get('timeout'))) await new Promise((resolve) => setTimeout(resolve, 200));
      const messages = waits === 2 ? [mail] : [];
      return Response.json({ success: true, messages, cursor: `c${waits}`, timed_out: !messages.length });
    },
  });
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/events': {} } } };
  const send = (method, params = {}, signal) => mf.dispatchFetch(`${ORIGIN}/mcp`, {
    method: 'POST', signal,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': method, ...(params.name ? { 'Mcp-Name': params.name } : {}), Authorization: 'Bearer good-key' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method, params: { ...params, _meta: meta } }),
  });
  const rpc = async (method, params) => {
    const text = await (await send(method, params)).text();
    return JSON.parse(text.startsWith('{') ? text : text.split('\n').filter((line) => line.startsWith('data:')).at(-1).slice(5));
  };

  const { capabilities } = (await rpc('server/discover')).result;
  assert.deepEqual(capabilities.extensions, { 'io.modelcontextprotocol/events': {} });
  assert.deepEqual(capabilities.events, {});
  const [type] = (await rpc('events/list')).result.events;
  assert.equal(type.name, 'email.received');
  assert.deepEqual(type.delivery, ['poll', 'push', 'webhook']);

  const empty = (await rpc('events/poll', { name: 'email.received', arguments: { sender_domain: 'example.com' } })).result;
  assert.deepEqual({ ...empty, resultType: undefined, _meta: undefined }, { events: [], cursor: 'c1', truncated: false, hasMore: false, nextPollMs: 10000, resultType: undefined, _meta: undefined });
  assert.deepEqual(calls.at(-1).query, { sender_domain: 'example.com', timeout: '0', limit: '20' });
  const polled = (await rpc('events/poll', { name: 'email.received', cursor: 'c1', maxEvents: 5 })).result;
  assert.deepEqual(polled.events, [{
    eventId: 'm1', name: 'email.received', timestamp: '2025-12-16T00:00:00.000Z',
    data: { message_id: 'm1', thread_id: 't1', inbox: 'support@mailly.site', from_address: 'ana@example.com', from_name: 'Ana', subject: 'Order', received_at: '2025-12-16T00:00:00.000Z', folder: 'inbox', attachment_count: 1 },
  }]);
  assert.equal(calls.at(-1).query.cursor, 'c1');
  assert.equal(polled.cursor, 'c2');

  assert.equal((await rpc('events/poll', { name: 'email.sent' })).error.code, -32023);
  assert.equal((await rpc('events/poll', { name: 'email.received', arguments: { body: 'x' } })).error.code, -32602);
  assert.equal((await rpc('events/stream', { name: 'email.received', arguments: { address: 'missing@mailly.site' } })).error.code, -32602);

  // Push: confirmation, then each event and a heartbeat after each quiet long-poll; aborting stops the waits.
  waits = 1;
  const abort = new AbortController();
  const response = await send('events/stream', { name: 'email.received', cursor: 'c1', heartbeatMs: 8000 }, abort.signal);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const frames = () => text.split('\n').filter((line) => line.startsWith('data:')).map((line) => JSON.parse(line.slice(5)));
  while (frames().length < 3) text += decoder.decode((await reader.read()).value, { stream: true });
  const [active, event, heartbeat] = frames();
  assert.deepEqual([active, event, heartbeat].map((frame) => frame.method), ['notifications/events/active', 'notifications/events/event', 'notifications/events/heartbeat']);
  assert.deepEqual(active.params, { cursor: 'c1', truncated: false, heartbeatMs: 8000, _meta: { 'io.modelcontextprotocol/subscriptionId': 9 } });
  assert.equal(event.params.eventId, 'm1');
  assert.equal(event.params.cursor, 'c2');
  assert.equal(heartbeat.params.cursor, 'c3');
  assert.equal(calls.at(-1).query.timeout, '5');
  await reader.cancel();
  abort.abort();
  await new Promise((resolve) => setTimeout(resolve, 600));
  const settled = waits;
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(waits, settled, 'no more waits after the client leaves');
});

test('MCP events webhook mode: subscribe and unsubscribe go to the subscription API; a failed callback is a CallbackEndpointError', async (t) => {
  const { mf, calls } = await worker(t, {
    api: async (url, request) => {
      if (url.pathname !== '/inbox/event-subscriptions') return null;
      const { body } = calls.at(-1);
      if (request.method === 'DELETE') return Response.json({ success: true, removed: true });
      if (body.url.endsWith('/broken')) return Response.json({ success: false, error: 'Callback verification failed: timeout', code: 'callback_failed', reason: 'timeout' }, { status: 422 });
      return Response.json({ success: true, id: 'sub_abc', refresh_before: '2026-12-23T00:00:00.000Z', cursor: null, truncated: false });
    },
  });
  const rpc = async (method, params) => {
    const response = await mf.dispatchFetch(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18', Authorization: 'Bearer good-key' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const text = await response.text();
    return JSON.parse(text.startsWith('{') ? text : text.split('\n').filter((line) => line.startsWith('data:')).at(-1).slice(5));
  };
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'chatgpt', version: '0' } });
  assert.deepEqual(init.result.capabilities.events, {});

  const delivery = { mode: 'webhook', url: 'https://hooks.example.com/cb', secret: `whsec_${'A'.repeat(44)}` };
  const subscribed = await rpc('events/subscribe', { name: 'email.received', arguments: { sender_domain: 'example.com' }, delivery, cursor: null, ttlMs: 3600000 });
  assert.deepEqual(subscribed.result, { id: 'sub_abc', refreshBefore: '2026-12-23T00:00:00.000Z', cursor: null, truncated: false });
  assert.equal(calls.at(-1).method, 'PUT');
  assert.deepEqual(calls.at(-1).body, { name: 'email.received', arguments: { sender_domain: 'example.com' }, url: delivery.url, secret: delivery.secret, ttl_ms: 3600000 });

  const broken = await rpc('events/subscribe', { name: 'email.received', delivery: { ...delivery, url: 'https://hooks.example.com/broken' } });
  assert.deepEqual([broken.error.code, broken.error.data.reason], [-32015, 'timeout']);
  assert.equal((await rpc('events/subscribe', { name: 'email.sent', delivery })).error.code, -32023);

  const removed = await rpc('events/unsubscribe', { name: 'email.received', arguments: { sender_domain: 'example.com' }, delivery: { mode: 'webhook', url: delivery.url } });
  assert.ok(!removed.error);
  assert.equal(calls.at(-1).method, 'DELETE');
  assert.deepEqual(calls.at(-1).query, {});
});
