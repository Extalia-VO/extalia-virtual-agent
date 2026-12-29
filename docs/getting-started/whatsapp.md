# WhatsApp Business alerts

The monitor is off by default. It sends a short English completion or review
notice for new scheduled tasks and Knowledge updates after Extalia saves the
workspace report. One host can monitor one workspace for one verified
recipient. A notification contains no workspace name, file path, prompt,
worker conversation or report text. Open Workspace Reports for details.
Incoming messages cannot start chat or approve actions.

## Before connecting

Confirm that your account, recipient country, use case, consent record,
templates and price schedule meet the requirements in
[ADR 0101](../adr/0101-whatsapp-conditional-monitoring-adapter.md).
Check [Meta policy](https://business.whatsapp.com/policy),
[pricing](https://business.whatsapp.com/products/platform-pricing)
and your account's current terms. Keep a written approval reference.
Synthetic tests do not establish live eligibility or billing.

## Connect one recipient

1. In **Settings → Gateway → WhatsApp**, choose the workspace. Enter the
   recipient's international number as digits only. Use the WhatsApp Business
   Account ID and the sending **phone number ID** from Meta.
2. Supply the Cloud API access token, app secret and a separate random webhook
   verification token of at least 16 characters. The token needs messaging
   access and, for optional templates, template read access. Extalia stores
   these values and the full recipient number in the host credential store.
3. Choose an unused local port. Configure the per-alert upper cost estimate,
   monthly limit and monthly workspace limit in the same positive integer unit,
   such as thousandths of the billing currency. Set conservative estimates
   covering the account rate card and charges. Record the written eligibility
   ID and check consent, then select **Start verification**.
4. Publish **only** the displayed loopback callback path `/hooks/whatsapp`
   through an operator-controlled HTTPS reverse proxy. Keep the Bridge and all
   other endpoints private. Preserve the raw body and `X-Hub-Signature-256`.
   Disable logging of query strings, payloads and credentials at the proxy.
   Confirm the GET challenge with the verification token in Meta and subscribe
   the account to the `messages` field. See
   [Meta webhooks](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview/).
5. Share the displayed `START` code privately with the recipient. Have them
   send that exact text to the registered WhatsApp business number. Refresh the
   settings until the opt-in is verified. A pending code changes on restart.
   The listener checks the signature, account ID, sender number ID and recipient.
   Sending `STOP` or `BERHENTI` revokes consent. A system identity event also
   revokes consent. Disconnect, verify identity and set up again to resume.

The listener binds only to `127.0.0.1`. It accepts at most 120 requests per
minute and 64 KiB per request. Keep the host, listener and proxy online to
receive opt-outs and receipts. If callbacks are interrupted, disconnect and
reconfirm consent before resuming. Reconnect after changes to the workspace
boundary. Disconnecting removes the credential bundle. Budget reservations
survive disconnection.

## Delivery and cost

The monitor uses Graph API v25.0 for message and template requests.
Review [Graph version support](https://developers.facebook.com/docs/graph-api/changelog/versions)
when certifying the deployment. During the 24-hour service window after
verified inbound text, alerts use plain text. Outside the window, sending
requires an optional approved utility template with a single positional body
parameter for the status. Include the service name and opt-out instructions in
the approved text. Extalia checks the exact name, language, approval status and
utility category against Meta on each template dispatch. An unverified
template blocks the alert. Refresh to see the five most recent attempts.

Each attempted send reserves its full estimated cost before contacting the
messages endpoint. Totals reset at the start of each UTC month. They are
conservative estimates. Reconcile actual costs in the provider's billing
records. Each report is attempted at most once. History, unchanged Knowledge
and skipped reports are not replayed. Acceptance records an API message ID.
Only a signed callback can confirm delivery or reading. An ambiguous result
remains unconfirmed until a matching callback arrives. No automatic resend
takes place.

Use an approved test account to check both delivery paths, actual charges,
STOP, signed receipts and revocation before production activation. A failed
alert leaves the original task and its Workspace Reports entry intact.
