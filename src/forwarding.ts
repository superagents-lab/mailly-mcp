import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { MaillyApi } from './server';
import type { McpPrincipal } from './principal';
import { SCOPES } from './scopes';
import { DESTRUCTIVE, GUARD, OUTWARD, READ, path, run } from './common';

const id = z.string().min(1).max(128);
const address = z.string().min(3).max(320);
// Forwarding copies the user's incoming mail to other mailboxes, so every change needs an explicit, reviewed request.
const confirmed = z.literal(true).describe('Set only after the user explicitly asked for this change and reviewed the exact addresses and settings in this conversation');
const DOCS = 'How forwarding works: https://mailly.site/docs/forwarding';
const CONFIRM = 'A new destination gets a confirmation email and receives nothing until its recipient clicks Confirm; you cannot confirm it yourself. The account email is confirmed already.';
const BEHAVIOR = 'Forwarded mail comes from the inbox address as "Sender via Mailly" with Reply-To set to the original sender, subject and body unchanged, and counts as one sent email per destination. Spam, bounces, auto-replies and mail already forwarded 3 times are never forwarded; mailing lists only with include_lists.';

const filterList = z.array(z.string().min(1).max(200)).max(50);
const filters = z.object({
  to_addresses: filterList.optional().describe('Workspace-wide rules only: only mail sent to these inbox addresses'),
  from_include: filterList.optional().describe('Only senders matching an address or domain'),
  from_exclude: filterList.optional().describe('Skip senders matching an address or domain'),
  subject_include: filterList.optional().describe('Only subjects containing one of these keywords'),
  subject_exclude: filterList.optional().describe('Skip subjects containing one of these keywords'),
}).nullable().optional().describe('Which mail to forward; on update omitted lists keep their values, null clears all filters');

type RuleArgs = {
  address_id?: string | null; name?: string | null; to?: string[]; include_lists?: boolean; enabled?: boolean;
  filters?: { to_addresses?: string[]; from_include?: string[]; from_exclude?: string[]; subject_include?: string[]; subject_exclude?: string[] } | null;
};

const defined = (entries: Record<string, unknown>) => Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));

const ruleBody = (args: RuleArgs) => defined({
  address_id: args.address_id,
  name: args.name,
  to: args.to,
  filters: args.filters === null ? null : args.filters && defined({
    toAddresses: args.filters.to_addresses,
    fromInclude: args.filters.from_include,
    fromExclude: args.filters.from_exclude,
    subjectInclude: args.filters.subject_include,
    subjectExclude: args.filters.subject_exclude,
  }),
  include_lists: args.include_lists,
  enabled: args.enabled,
});

// Model-facing inbound auto-forwarding (rules, confirmed destinations, delivery log), backed by the same REST routes as the CLI.
export function registerForwardingTools(server: McpServer, api: MaillyApi, principal: McpPrincipal) {
  if (!principal.scopes.includes(SCOPES.manage)) return;

  server.registerTool('mailly_get_forwarding', {
    title: 'Auto-forwarding settings',
    description: `Read the workspace's auto-forwarding rules (inbox address or workspace-wide, destinations, filters, include_lists, enabled) and destinations with their status: pending (waiting for the recipient to confirm), verified, or disabled (after a hard bounce or spam complaint, see disabled_reason). ${DOCS}`,
    inputSchema: z.object({}),
    annotations: READ,
  }, () => run(() => api('GET', '/inbox/forwarding')));

  server.registerTool('mailly_save_forwarding_rule', {
    title: 'Save auto-forwarding rule',
    description: `Create (mode=create, needs to) or update (mode=update, needs rule_id; omitted fields keep their values) a rule that forwards new incoming mail on one inbox address, or on every address when address_id is null, to 1-5 destinations. Addresses in to that are not destinations yet are added and sent a confirmation email. ${CONFIRM} ${BEHAVIOR} At most 20 rules and 100 forwards per rule per hour. ${DOCS} ${GUARD}`,
    inputSchema: z.object({
      mode: z.enum(['create', 'update']),
      rule_id: id.optional().describe('Rule ID frule_... (update)'),
      address_id: id.nullable().optional().describe('Inbox address ID; null or omitted on create = every address in the workspace'),
      name: z.string().max(100).nullable().optional(),
      to: z.array(address).min(1).max(5).optional().describe('Destination email addresses; replaces the list on update'),
      filters,
      include_lists: z.boolean().optional().describe('Also forward newsletters and bulk mail (default false)'),
      enabled: z.boolean().optional().describe('false keeps the rule but stops forwarding'),
      confirmed,
    }),
    annotations: OUTWARD,
  }, ({ mode, rule_id, confirmed: _, ...args }) => run(() => {
    if (mode === 'create') {
      if (rule_id) throw new Error('rule_id is only valid with mode=update');
      if (!args.to?.length) throw new Error('mode=create needs to');
      return api('POST', '/inbox/forwarding/rules', { body: ruleBody(args) });
    }
    if (!rule_id) throw new Error('mode=update needs rule_id');
    const body = ruleBody(args);
    if (!Object.keys(body).length) throw new Error('Nothing to update');
    return api('PATCH', `/inbox/forwarding/rules/${path(rule_id)}`, { body });
  }));

  server.registerTool('mailly_add_forwarding_destination', {
    title: 'Add forwarding destination',
    description: `Add a destination address and send it a confirmation email, or with destination_id send the confirmation email again (also re-enables a disabled destination; at most once a minute). ${CONFIRM} Adding a destination forwards nothing by itself: use it in a rule with mailly_save_forwarding_rule. ${DOCS} ${GUARD}`,
    inputSchema: z.object({
      address: address.optional().describe('Destination email address to add'),
      destination_id: id.optional().describe('Existing destination fdst_... to send the confirmation email again'),
      confirmed,
    }),
    annotations: OUTWARD,
  }, ({ address, destination_id }) => run(() => {
    if (!address === !destination_id) throw new Error('Pass exactly one of address or destination_id');
    return destination_id
      ? api('POST', `/inbox/forwarding/destinations/${path(destination_id)}/resend-verification`)
      : api('POST', '/inbox/forwarding/destinations', { body: { address } });
  }));

  server.registerTool('mailly_remove_forwarding', {
    title: 'Remove auto-forwarding rule or destination',
    description: `With rule_id, delete that rule (mail already forwarded is not affected). With destination_id, remove the destination from every rule; rules left with no destination are turned off. To pause a rule instead, use mailly_save_forwarding_rule with enabled=false. ${GUARD}`,
    inputSchema: z.object({ rule_id: id.optional(), destination_id: id.optional(), confirmed }),
    annotations: DESTRUCTIVE,
  }, ({ rule_id, destination_id }) => run(() => {
    if (!rule_id === !destination_id) throw new Error('Pass exactly one of rule_id or destination_id');
    return rule_id
      ? api('DELETE', `/inbox/forwarding/rules/${path(rule_id)}`)
      : api('DELETE', `/inbox/forwarding/destinations/${path(destination_id!)}`);
  }));

  server.registerTool('mailly_list_forwarding_deliveries', {
    title: 'Auto-forwarding deliveries',
    description: 'List forwarding attempts, newest first: one row per email and destination with status (queued, sending, sent, skipped, failed), skip_reason (for example destination_pending, mailing_list, auto_submitted, forward_loop, rate_limited, suppressed, insufficient_balance), attempts, last_error and sent_message_id. Failed sends are retried automatically up to 5 times. Pass next_cursor back as cursor for the next page.',
    inputSchema: z.object({
      email_id: id.optional().describe('Only this incoming email'),
      rule_id: id.optional().describe('Only this rule'),
      status: z.enum(['queued', 'sending', 'sent', 'skipped', 'failed']).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      cursor: z.string().max(200).optional(),
    }),
    annotations: READ,
  }, ({ email_id, rule_id, status, limit, cursor }) => run(() => api('GET', '/inbox/forwarding/deliveries', {
    query: { email_id, rule_id, status, limit: limit === undefined ? undefined : String(limit), cursor },
  })));

  if (!principal.scopes.includes(SCOPES.send)) return;
  server.registerTool('mailly_retry_forwarding_delivery', {
    title: 'Retry auto-forwarding delivery',
    description: `Forward one failed or skipped delivery again now, for example after the destination confirmed or the balance was topped up. It sends a real email and counts as one sent email, so only on the user's request. ${GUARD}`,
    inputSchema: z.object({ delivery_id: id, confirmed }),
    annotations: OUTWARD,
  }, ({ delivery_id }) => run(() => api('POST', `/inbox/forwarding/deliveries/${path(delivery_id)}/retry`)));
}
