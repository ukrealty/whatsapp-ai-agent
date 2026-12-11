# Zoho push diagnostics: patch for your deployed server.mjs

Your server already logs every MCP call. If Render shows nothing, requests are not reaching it. This patch adds a log line for EVERY request, a recent-events page, a Zoho connection check and a test-lead push.

## Edits to server.mjs (5 small ones)

0. Add at the top with the other imports:
   `import crypto from "node:crypto";`
1. Paste **A** after section 1 (environment check).
2. Paste **B** right after `app.use(express.json({ limit: "1mb" }));`
3. Replace the whole "8. MCP REQUEST LOGGING" middleware with **C**.
4. Paste **D** just before "12. START SERVER".
5. Add the three lines in **E** inside the tool handler where its comments say.

Commit to GitHub; Render redeploys. Never share your API key in chat.

## A. Helpers
```js
// ---------- DIAGNOSTICS: helpers (paste after section 1) ----------
const recentEvents = [];

function record(type, detail = {}) {
  recentEvents.push({ time: new Date().toISOString(), type, ...detail });
  if (recentEvents.length > 100) recentEvents.shift();
}

function maskMobile(value) {
  const d = String(value || "").replace(/\D/g, "");
  return d.length > 4 ? "*".repeat(d.length - 4) + d.slice(-4) : "****";
}

function diagAuth(req, res, next) {
  const given = Buffer.from(String(req.header("X-API-Key") || ""));
  const want = Buffer.from(String(process.env.MCP_API_KEY));
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}
```

## B. Log every request
```js
// ---------- DIAGNOSTICS: log EVERY request (paste right after app.use(express.json(...))) ----------
app.use((req, _res, next) => {
  if (req.path !== "/health") {
    console.log(
      `[REQUEST] ${new Date().toISOString()} ${req.method} ${req.originalUrl} ua=${req.headers["user-agent"] || "-"}`
    );
    record("request", { method: req.method, path: req.path });
  }
  next();
});
```

## C. Replacement MCP request logger
```js
// ---------- DIAGNOSTICS: replaces the whole "8. MCP REQUEST LOGGING" middleware ----------
app.use("/mcp", (req, _res, next) => {
  const rpc = req.body || {};
  const info = {
    http: req.method,
    rpc_method: rpc.method || null,
    tool: rpc.params?.name || null,
    forwarded_for: req.headers["x-forwarded-for"] || null
  };
  console.log("[MCP REQUEST]", JSON.stringify(info));
  record("mcp_request", info);
  next();
});
```

## D. Diagnostic routes
```js
// ---------- DIAGNOSTICS: routes (paste just before "12. START SERVER") ----------

// 1) What has this server received recently? (no customer data, mobiles masked)
app.get("/diagnostics/recent", diagAuth, (_req, res) => {
  res.json({ count: recentEvents.length, events: recentEvents.slice().reverse() });
});

// 2) Can we reach Zoho? Checks token refresh and read access to Leads.
app.get("/diagnostics/zoho", diagAuth, async (_req, res) => {
  const optionalEnv = [
    "ZOHO_FIELD_PROJECT", "ZOHO_FIELD_CONFIGURATION", "ZOHO_FIELD_BUDGET",
    "ZOHO_FIELD_PURPOSE", "ZOHO_FIELD_BUYING_TIMELINE", "ZOHO_FIELD_PREFERRED_VISIT_DATE",
    "ZOHO_FIELD_PREFERRED_VISIT_TIME", "ZOHO_FIELD_CUSTOMER_LANGUAGE",
    "ZOHO_FIELD_CUSTOMER_CONSENT", "DEFAULT_COMPANY"
  ];
  const result = {
    accounts_url: ACCOUNTS_URL,
    api_domain: API_DOMAIN,
    lead_source: LEAD_SOURCE,
    optional_env_set: Object.fromEntries(optionalEnv.map((k) => [k, Boolean(process.env[k]?.trim())]))
  };

  try {
    cachedAccessToken = null;
    accessTokenExpiresAt = 0;
    await getZohoAccessToken();
    result.token = "ok";
  } catch (e) {
    result.token = "failed";
    result.token_error = e.message;
    record("diagnostic_zoho", { token: "failed" });
    return res.status(502).json(result);
  }

  try {
    const r = await fetch(`${API_DOMAIN}/crm/v8/Leads?fields=id&per_page=1`, {
      headers: { Authorization: `Zoho-oauthtoken ${cachedAccessToken}` }
    });
    const text = await r.text();
    result.leads_read_http = r.status;
    result.leads_read = r.status === 200 || r.status === 204 ? "ok" : "failed";
    if (result.leads_read === "failed") result.leads_read_error = text.slice(0, 500);
  } catch (e) {
    result.leads_read = "failed";
    result.leads_read_error = e.message;
  }

  record("diagnostic_zoho", { token: result.token, leads_read: result.leads_read });
  res.status(result.leads_read === "ok" ? 200 : 502).json(result);
});

// 3) Push a clearly fake lead through the SAME code path the agent uses.
//    Add ?cleanup=true to delete it again. Use only a fake mobile: a real
//    number that already exists in Zoho would be updated.
app.post("/diagnostics/test-lead", diagAuth, async (req, res) => {
  const mobile = String(req.query.mobile || "+919999900001");
  try {
    const saved = await zohoUpsertLead({
      full_name: "ZZ Test Lead",
      mobile,
      consent: true,
      conversation_summary: "Diagnostics test from /diagnostics/test-lead. Safe to delete."
    });
    record("diagnostic_test_lead", { action: saved.action, lead_id: saved.lead_id });

    let cleanup_http = null;
    if (req.query.cleanup === "true" && saved.lead_id) {
      const d = await fetch(`${API_DOMAIN}/crm/v8/Leads?ids=${saved.lead_id}`, {
        method: "DELETE",
        headers: { Authorization: `Zoho-oauthtoken ${cachedAccessToken}` }
      });
      cleanup_http = d.status;
    }
    res.json({ ok: true, saved, cleanup_http });
  } catch (e) {
    record("diagnostic_test_lead_failed", { error: e.message });
    res.status(502).json({ ok: false, error: e.message });
  }
});
```

## E. Tool handler lines
```js
// ---------- DIAGNOSTICS: three one-line additions inside the tool handler ----------
// (1) right after console.log("[CRM TOOL] upsert_celestique_lead called");
record("tool_called", {
  project: args.project_name || null,
  consent: args.consent,
  mobile: maskMobile(args.mobile)
});

// (2) right after const saved = await zohoUpsertLead(args);
record("zoho_success", { action: saved.action, lead_id: saved.lead_id });

// (3) inside catch, right after const errorMessage = ...;
record("zoho_failed", { error: errorMessage });
```

## How to test (replace KEY and run from any terminal)

1. Is Zoho reachable from Render?
   `curl -s https://whatsapp-ai-agent-4y8j.onrender.com/diagnostics/zoho -H "X-API-Key: KEY"`
   Want: `"token":"ok"` and `"leads_read":"ok"`.
2. Push a fake lead to Zoho and delete it again:
   `curl -s -X POST "https://whatsapp-ai-agent-4y8j.onrender.com/diagnostics/test-lead?cleanup=true" -H "X-API-Key: KEY"`
   Want: `"ok":true` with an `action` of `insert`. Drop `?cleanup=true` to see it in Zoho first.
   The test lead fires your Zoho "workflow" trigger, so a notification may go out.
3. Does the MCP endpoint answer with the tool?
   `curl -s -X POST https://whatsapp-ai-agent-4y8j.onrender.com/mcp -H "X-API-Key: KEY" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`
   Want: a response naming `upsert_celestique_lead`.
4. After a Meta sandbox chat, see what arrived:
   `curl -s https://whatsapp-ai-agent-4y8j.onrender.com/diagnostics/recent -H "X-API-Key: KEY"`

## Reading the result
- Nothing in `recent` after a chat: Meta never called your server (connector URL, key, or tool not enabled for the agent).
- `mcp_request` with `tools/list` but no `tool_called`: Meta sees the tool but the agent never decides to call it (prompt or consent flow).
- `tool_called` then `zoho_failed`: the error text says why (token, field name, mandatory field).
- `tool_called` then `zoho_success`: the lead is in Zoho; check Leads by mobile number.
