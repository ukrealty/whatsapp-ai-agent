# Go-live checklist
Your original setup guide still applies for Zoho OAuth and the Meta connector curl commands. Changes:
- The server inserts first, then updates on duplicate mobile (not the Upsert API). Mobile MUST be unique in Zoho.
- Existing leads keep their Lead Source and Company; new details are appended to Description.

1. Zoho: make Mobile unique. Convert old numbers to +91XXXXXXXXXX or they will not match. Add Lead Source "WhatsApp AI Agent". Scopes: ZohoCRM.modules.leads.CREATE,READ,UPDATE
2. GitHub: PRIVATE repo; upload these files (never .env or node_modules).
3. Render: always-on paid Web Service. Build `npm install`, Start `npm start`, health check `/health`. Add the .env.example variables. Key: `openssl rand -hex 32`
4. Meta: create connector (base_url ends /mcp), upsertApiKey (header X-API-Key), refreshMCPTools. Require status READY, tool_count 1.
5. Agent instructions: paste your master instructions after fixing:
   - Delete or complete the "[ADD HERE: Versova...]" line.
   - "Boulevard" and "2.5 BHK" are allowed values but have no project facts. Add facts or remove them (also in server.js).

## Test in Meta sandbox before launch (check Zoho each time)
| Customer does | Expected |
|---|---|
| "I want a site visit Sunday 11am" | Asks name, then mobile, then consent |
| Gives name + number, says Yes | One new lead |
| Adds budget | Same lead updated |
| Says No to consent | No lead |
| Refuses number | No lead; sales line shared |
| Gives 12345 | Asked again |
| Repeats in Hindi and Marathi | Same behaviour |
| Zoho credentials wrong (staging) | No "saved" claim; sales line shared |

## Operations
Watch Render logs for `lead_failed`. Rotate the API key if exposed. No rate limiting is included.
Indian mobile numbers only; NRI numbers are rejected.
