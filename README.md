# UK Realty – Meta Business Agent ↔ Zoho CRM MCP connector

This is a starter MCP server for a Meta Business Agent connector. It exposes one write tool:
`upsert_celestique_lead`, which writes a qualified, consented Celestique Gardens enquiry to Zoho CRM Leads using the Zoho CRM v8 Upsert API.

## Important boundaries

- This project is a starter implementation, not a deployed integration.
- The Meta connector documentation supplied by UK Realty specifies `connector_protocol: HTTP`, connector CRUD, API-key/OAuth credential configuration, and `refreshMCPTools`. It does not itself supply your WhatsApp Business Phone Number ID, Meta access token, Zoho credentials, or your CRM field API names.
- Confirm that the Meta connector's MCP client accepts the MCP Streamable HTTP transport used at `/mcp`. The `refreshMCPTools` call is the definitive compatibility test.
- This server does not send WhatsApp messages, confirm appointments, change inventory, or set prices.
- The tool requires explicit customer consent before writing to CRM.
- Mobile must be configured as a Zoho unique field for the `duplicate_check_fields: ["Mobile"]` upsert strategy. Clean existing duplicates before enabling uniqueness.
- Do not expose Zoho refresh tokens, client secrets, Meta access tokens, or the MCP API key in chat, browser code, GitHub, or screenshots.

## 1. Zoho setup

1. Sign in to the UK Realty Zoho CRM production organization.
2. Open Zoho API Console: https://api-console.zoho.in/
3. Create a **Server-based Application**.
4. Set the redirect URI to the exact callback URL used during authorization. For a simple first setup, use a secure temporary callback receiver controlled by your developer; do not invent a redirect URI.
5. Generate an authorization code with offline access and the scopes:
   - `ZohoCRM.modules.leads.CREATE`
   - `ZohoCRM.modules.leads.READ`
   - `ZohoCRM.modules.leads.WRITE`
6. Exchange the authorization code at `https://accounts.zoho.in/oauth/v2/token` using `grant_type=authorization_code`, `client_id`, `client_secret`, `redirect_uri`, and `code`. Save the returned `refresh_token` securely. Authorization codes are short-lived and single-use.
7. Confirm the CRM API domain returned by Zoho. For an India account it is commonly `https://www.zohoapis.in`; use the `api_domain` actually returned by your token response.
8. In Zoho CRM, ensure the Leads module has a `Mobile` field and clean duplicate mobile numbers.
9. Mark Mobile as a unique field ("Do not allow duplicate values"). If your organization cannot make Mobile unique, do not deploy this code unchanged; replace the deduplication method with a reviewed exact-match COQL/search-and-update implementation.
10. Add `WhatsApp AI Agent` as a Lead Source picklist option, or change `ZOHO_LEAD_SOURCE` to an existing exact option.
11. Review the Leads layout's mandatory fields. If Company is mandatory, set `DEFAULT_COMPANY` to the value approved by UK Realty.
12. Find custom field API names under Setup → Developer Hub → APIs & SDKs → API Names → Leads. Put those API names in the optional `ZOHO_FIELD_*` environment variables. Leave them blank if you want the data in Description only.

## 2. Deploy to Render

1. Create a GitHub repository named `uk-realty-meta-zoho-mcp`.
2. Upload these project files to the repository.
3. In Render, choose **New → Web Service**, connect the repository, and use:
   - Runtime: Node
   - Build command: `npm install`
   - Start command: `npm start`
   - Node: 20 or newer
   - Health check path: `/health`
4. Add environment variables from `.env.example` in Render's Environment tab. Never commit `.env`.
5. Set `MCP_API_KEY` to a long random secret (at least 32 random bytes).
6. Set the Zoho client ID, client secret and refresh token.
7. Set `ZOHO_ACCOUNTS_URL=https://accounts.zoho.in`.
8. Set `ZOHO_API_DOMAIN` to the API domain returned by Zoho OAuth; for India this is commonly `https://www.zohoapis.in`.
9. Deploy. Confirm `https://YOUR-RENDER-SERVICE.onrender.com/health` returns `{"status":"ok",...}`.

## 3. Create the Meta connector

Use the WhatsApp **Business Phone Number ID** as `entity_id` — not the visible phone number `+1 (711) 406-9895`, not the WABA ID, and not the business portfolio ID.

The connector API base in the supplied Meta reference is:

`https://api.facebook.com/{entity_id}/agent_connectors`

Every request uses:
- `Authorization: Bearer YOUR_META_SYSTEM_USER_ACCESS_TOKEN`
- `X-API-Version: 2.0.0`
- `Content-Type: application/json`

The Meta token must belong to an app/user authorized for this WhatsApp Business Phone Number ID and the required Meta Business Agent capability. Use the permissions and token procedure in Meta's current Get API key documentation.

Create the connector:

```bash
curl --request POST \
  --url "https://api.facebook.com/${WHATSAPP_PHONE_NUMBER_ID}/agent_connectors/" \
  --header "Authorization: Bearer ${META_ACCESS_TOKEN}" \
  --header "X-API-Version: 2.0.0" \
  --header "Content-Type: application/json" \
  --data '{
    "name": "uk_realty_zoho_crm",
    "description": "UK Realty CRM tools for creating or updating consented Celestique Gardens property enquiries in Zoho CRM.",
    "base_url": "https://YOUR-RENDER-SERVICE.onrender.com/mcp",
    "connector_protocol": "HTTP",
    "auth_type": "API_KEY",
    "auth_config": {
      "oauth2_client_credentials": null,
      "api_key": null
    },
    "requires_certificate": false
  }'
```

Save the exact `id` returned by Meta as `CONNECTOR_ID`.

Set the API key. Use the same value as `MCP_API_KEY` in Render:

```bash
curl --request POST \
  --url "https://api.facebook.com/${WHATSAPP_PHONE_NUMBER_ID}/agent_connectors/${CONNECTOR_ID}/upsertApiKey" \
  --header "Authorization: Bearer ${META_ACCESS_TOKEN}" \
  --header "X-API-Version: 2.0.0" \
  --header "Content-Type: application/json" \
  --data "{
    \"api_key_config\": {
      \"headers\": [
        {
          \"field_name\": \"X-API-Key\",
          \"value\": \"${MCP_API_KEY}\",
          \"prefix\": \"\"
        }
      ],
      \"query_params\": [],
      \"body_params\": []
    }
  }"
```

Refresh MCP tools:

```bash
curl --request POST \
  --url "https://api.facebook.com/${WHATSAPP_PHONE_NUMBER_ID}/agent_connectors/${CONNECTOR_ID}/refreshMCPTools" \
  --header "Authorization: Bearer ${META_ACCESS_TOKEN}" \
  --header "X-API-Version: 2.0.0" \
  --header "Content-Type: application/json" \
  --data '{}'
```

A successful response should show `mcp_tool_sync.status` as `READY` and `tool_count` greater than zero. The supplied Meta reference notes that a refresh can return HTTP 200 while the refresh metadata reports `ERROR`; inspect the returned status rather than HTTP status alone.

## 4. Test the Zoho write tool

Use Meta's Test your agent sandbox and ask it to capture a test lead. Do not use a real customer's personal data for the first test.

Expected tool input:

```json
{
  "full_name": "Test Customer",
  "mobile": "+919999000001",
  "email": "test@example.com",
  "configuration": "2 BHK",
  "budget": "Around INR 1.2 Cr",
  "purpose": "Self-use",
  "buying_timeline": "Within 3 months",
  "preferred_visit_date": "2026-12-06",
  "preferred_visit_time": "11:00 AM",
  "customer_language": "English",
  "consent": true,
  "conversation_summary": "Test lead from Meta Business Agent sandbox."
}
```

Expected result:
- Tool returns `success: true`.
- Zoho CRM returns an `action` of `insert` for the first test.
- A repeated test using the same mobile should return `action: update`, assuming Mobile uniqueness is correctly configured.
- A false consent value must return an error and must not write the lead.

Delete the test record from Zoho after confirming the flow.

## 5. Meta agent instructions

Add this instruction to the agent:

"When a customer expresses genuine interest in Celestique Gardens, collect their name and WhatsApp number (use the conversation's available number only if the platform provides it to the tool), plus configuration, budget, purpose, buying timeline, preferred visit date/time and preferred language. Ask for explicit consent before sharing their details with UK Realty sales. After consent, call `upsert_celestique_lead` with only facts the customer supplied. Do not invent missing values. Tell the customer the enquiry has been recorded only if the tool returns success. A requested site visit is not a confirmed appointment; say the sales team will confirm availability. If the tool fails, apologize and offer a human callback without claiming the CRM record was saved."

## 6. Production hardening before launch

- Use a paid Render service or another always-on host; avoid sleeping/free services for live agent tool calls.
- Add request logging with PII redaction. Never log access tokens, refresh tokens, API keys or full customer conversations.
- Add rate limiting, timeouts, and retry/backoff for transient Zoho errors.
- Add idempotency/event deduplication if the same customer turn can trigger a tool call more than once.
- Restrict Zoho scopes to Leads read/create/write only.
- Restrict the Meta connector API key to the MCP endpoint; rotate it if exposed.
- Test Meta tool discovery, tool invocation, Zoho duplicate handling, failed OAuth refresh, Zoho validation errors and human handover.
- Monitor Meta connector logs and Render logs after launch.

## References

- Meta Connectors API: https://developers.facebook.com/documentation/meta-business-agent/reference/configure/connectors
- Meta Connector Tools API: https://developers.facebook.com/documentation/meta-business-agent/reference/configure/connector-tools
- Zoho CRM v8 Upsert: https://www.zoho.com/crm/developer/docs/api/v8/upsert-records.html
- Zoho CRM OAuth: https://www.zoho.com/crm/developer/docs/api/v8/access-refresh.html
