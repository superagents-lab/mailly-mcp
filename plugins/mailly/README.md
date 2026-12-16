# Mailly for Claude

This plugin gives Claude a real email inbox through [Mailly](https://mailly.site).
Claude can search and read your mail, summarize what needs attention, draft
replies that wait for your review, wait for an email you are expecting,
and prepare templates, campaigns and workflows. Nothing is sent
until you have seen the exact text and recipients and approved it.

## What's inside

- **Mailly connector**: the remote Mailly MCP server. You sign in with your
  Mailly account through OAuth and choose which permissions to grant: read,
  draft, send and manage.
- **`mailly` skill**: tells Claude how to triage mail, draft and send replies
  safely, wait for incoming mail, and set up automation.

## Use it

1. Add the plugin, then connect the Mailly connector from the plugin's
   Connectors tab and sign in. No account yet? Claim an address at
   [mailly.site/onboard](https://mailly.site/onboard).
2. Ask things like:
   - "What in my inbox needs a reply today?"
   - "Draft a reply to the latest email from Acme and show it to me."
   - "Let me know when the reply from Acme arrives."
   - "Prepare a campaign to my newsletter audience from the October template."

## What the tools can do

The Mailly server's tools act on your Mailly workspace. Besides reading, they can:

- **Send email**: send a new email, reply, forward a message, approve a reply
  draft so it is sent, send a template test, and resend failed campaign
  deliveries.
- **Publish**: publish or archive templates and workflows, resume, pause or
  cancel a campaign, and move a quarantined message back to the inbox.
- **Delete**: delete messages, contacts, audiences and mailbox addresses,
  discard drafts, remove forwarding rules and incoming-mail webhooks, and
  cancel workflow runs.
- **Change access**: create mailbox addresses, add sending domains, set up
  rules that forward your incoming mail to another address, set webhooks that
  deliver your mail or delivery events to an outside URL, and change who is
  suppressed from or resubscribed to your mail.
- **Payments**: none. The tools cannot pay, buy plans or top up a balance.

Every tool that changes your workspace asks Claude to confirm that you asked
for that exact change. Sending, publishing and resuming also need you to have
seen the exact text and recipients first. When you sign in you can grant only
read access, or leave out the send and manage permissions.

## Data

The plugin itself stores nothing and runs no code on your machine. Claude talks
only to the Mailly MCP server at mcp.mailly.site, which forwards each request
with your sign-in to Mailly's API at api.mailly.site. Mailly handles your mail
under its [privacy policy](https://mailly.site/privacy) and
[terms](https://mailly.site/terms). Email content you ask about is returned to
Claude so it can answer you. The MCP server is open source.

## Support

Documentation: https://mailly.site/docs/clients/claude
Issues: https://github.com/superagents-lab/mailly-mcp/issues
