import "dotenv/config";
import crypto from "node:crypto";
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

// --------------------------------------------------
// 1. CHECK REQUIRED ENVIRONMENT VARIABLES
// --------------------------------------------------

const requiredEnv = [
  "MCP_API_KEY",
  "ZOHO_CLIENT_ID",
  "ZOHO_CLIENT_SECRET",
  "ZOHO_REFRESH_TOKEN"
];

for (const key of requiredEnv) {
  if (!process.env[key]) {
    console.error(`[STARTUP] Missing environment variable: ${key}`);
    process.exit(1);
  }
}

const ACCOUNTS_URL = (
  process.env.ZOHO_ACCOUNTS_URL || "https://accounts.zoho.in"
).replace(/\/$/, "");

const API_DOMAIN = (
  process.env.ZOHO_API_DOMAIN || "https://www.zohoapis.in"
).replace(/\/$/, "");

const LEAD_SOURCE =
  process.env.ZOHO_LEAD_SOURCE || "WhatsApp AI Agent";

const PORT = Number(process.env.PORT || 3000);

let cachedAccessToken = null;
let accessTokenExpiresAt = 0;

// --------------------------------------------------
// 1b. DIAGNOSTICS HELPERS
// --------------------------------------------------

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

// --------------------------------------------------
// 2. PHONE NUMBER CLEANING
// --------------------------------------------------

function cleanPhone(value) {
  const raw = String(value || "").trim();

  if (!raw) {
    throw new Error(
      "Mobile number is missing. Please collect the customer's WhatsApp number."
    );
  }

  const digits = raw.replace(/\D/g, "");

  if (digits.length < 8 || digits.length > 15) {
    throw new Error(
      "Invalid mobile number received. Expected 8–15 digits including country code."
    );
  }

  return `+${digits}`;
}

// --------------------------------------------------
// 3. OPTIONAL ZOHO CUSTOM FIELDS
// --------------------------------------------------

function optionalField(target, envName, value) {
  const apiName = process.env[envName]?.trim();

  if (
    apiName &&
    value !== undefined &&
    value !== null &&
    String(value).trim() !== ""
  ) {
    target[apiName] = value;
  }
}

// --------------------------------------------------
// 4. GET ZOHO ACCESS TOKEN
// --------------------------------------------------

async function getZohoAccessToken() {
  if (
    cachedAccessToken &&
    Date.now() < accessTokenExpiresAt - 60_000
  ) {
    console.log("[ZOHO AUTH] Using cached access token");
    return cachedAccessToken;
  }

  console.log("[ZOHO AUTH] Requesting a new Zoho access token");

  const form = new URLSearchParams({
    refresh_token: process.env.ZOHO_REFRESH_TOKEN,
    client_id: process.env.ZOHO_CLIENT_ID,
    client_secret: process.env.ZOHO_CLIENT_SECRET,
    grant_type: "refresh_token"
  });

  const response = await fetch(
    `${ACCOUNTS_URL}/oauth/v2/token`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: form
    }
  );

  const data = await response.json();

  if (!response.ok || !data.access_token) {
    console.error(
      "[ZOHO AUTH] Token refresh failed. HTTP status:",
      response.status,
      "Error:",
      data.error || "Unknown token error"
    );

    throw new Error(
      `Zoho token refresh failed (${response.status}): ${
        data.error || "Access token not received"
      }`
    );
  }

  cachedAccessToken = data.access_token;

  accessTokenExpiresAt =
    Date.now() +
    Number(data.expires_in || 3600) * 1000;

  console.log("[ZOHO AUTH] Access token received successfully");

  return cachedAccessToken;
}

// --------------------------------------------------
// 5. CREATE OR UPDATE ZOHO CRM LEAD
// --------------------------------------------------

async function zohoUpsertLead(input) {
  console.log("[ZOHO] Preparing lead record");

  const mobile = cleanPhone(input.mobile);

  const fullName = String(
    input.full_name || ""
  ).trim();

  const nameParts = fullName.split(/\s+/).filter(Boolean);

  const lastName = String(
    input.last_name || nameParts.slice(-1)[0] || ""
  ).trim();

  const firstName = String(
    input.first_name || nameParts.slice(0, -1).join(" ")
  ).trim();

  if (!lastName) {
    throw new Error(
      "Customer name is required. Zoho Leads requires Last_Name."
    );
  }

  if (input.consent !== true) {
    throw new Error(
      "Customer consent is required before sending their details to the sales CRM."
    );
  }

  const projectName = input.project_name || "General Enquiry";

  const descriptionLines = [
    `Project: ${projectName}`,
    `Configuration: ${input.configuration || "Not provided"}`,
    `Budget: ${input.budget || "Not provided"}`,
    `Purpose: ${input.purpose || "Not provided"}`,
    `Buying timeline: ${input.buying_timeline || "Not provided"}`,
    `Preferred site visit date: ${input.preferred_visit_date || "Not provided"}`,
    `Preferred site visit time: ${input.preferred_visit_time || "Not provided"}`,
    `Customer language: ${input.customer_language || "Not provided"}`,
    `Consent to sales follow-up: ${input.consent ? "Yes" : "No"}`,
    `WhatsApp enquiry summary: ${input.conversation_summary || "Not provided"}`
  ];

  const record = {
    Last_Name: lastName,
    Mobile: mobile,
    Lead_Source: LEAD_SOURCE,
    Description: descriptionLines.join("\n")
  };

  if (firstName) {
    record.First_Name = firstName;
  }

  if (input.email) {
    record.Email = String(input.email).trim();
  }

  if (process.env.DEFAULT_COMPANY) {
    record.Company = process.env.DEFAULT_COMPANY;
  }

  // Optional custom Zoho fields

  if (input.project_name) {
    optionalField(
      record,
      "ZOHO_FIELD_PROJECT",
      projectName
    );
  }

  optionalField(
    record,
    "ZOHO_FIELD_CONFIGURATION",
    input.configuration
  );

  optionalField(
    record,
    "ZOHO_FIELD_BUDGET",
    input.budget
  );

  optionalField(
    record,
    "ZOHO_FIELD_PURPOSE",
    input.purpose
  );

  optionalField(
    record,
    "ZOHO_FIELD_BUYING_TIMELINE",
    input.buying_timeline
  );

  optionalField(
    record,
    "ZOHO_FIELD_PREFERRED_VISIT_DATE",
    input.preferred_visit_date
  );

  optionalField(
    record,
    "ZOHO_FIELD_PREFERRED_VISIT_TIME",
    input.preferred_visit_time
  );

  optionalField(
    record,
    "ZOHO_FIELD_CUSTOMER_LANGUAGE",
    input.customer_language
  );

  optionalField(
    record,
    "ZOHO_FIELD_CUSTOMER_CONSENT",
    "Yes"
  );

  console.log("[ZOHO] Lead record prepared");
  console.log("[ZOHO] Lead source:", LEAD_SOURCE);
  console.log("[ZOHO] Sending upsert request to Zoho CRM");

  const accessToken = await getZohoAccessToken();

  const response = await fetch(
    `${API_DOMAIN}/crm/v8/Leads/upsert`,
    {
      method: "POST",
      headers: {
        "Authorization": `Zoho-oauthtoken ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        data: [record],
        duplicate_check_fields: ["Mobile"],
        trigger: ["workflow"]
      })
    }
  );

  const data = await response.json();

  console.log(
    "[ZOHO] CRM API HTTP status:",
    response.status
  );

  if (!response.ok) {
    const errorMessage =
      data?.data?.[0]?.message ||
      data?.message ||
      data?.code ||
      "Unknown Zoho API error";

    console.error(
      "[ZOHO] CRM API rejected the request:",
      errorMessage
    );

    throw new Error(
      `Zoho CRM upsert failed (${response.status}): ${JSON.stringify(data)}`
    );
  }

  const result = data?.data?.[0];

  if (!result || result.status !== "success") {
    console.error(
      "[ZOHO] Lead save was not confirmed:",
      result?.message || result?.code || "Unknown response"
    );

    throw new Error(
      `Zoho did not confirm the lead save: ${JSON.stringify(data)}`
    );
  }

  console.log("[ZOHO] Lead operation successful");
  console.log("[ZOHO] Action:", result.action || "Not specified");
  console.log("[ZOHO] Lead ID:", result.details?.id || "Not returned");

  return {
    success: true,
    action: result.action,
    lead_id: result.details?.id || null,
    duplicate_field: result.duplicate_field || null,
    message:
      result.message ||
      "Zoho CRM confirmed the lead operation.",
    project: projectName,
    mobile
  };
}

// --------------------------------------------------
// 6. CREATE MCP TOOL
// --------------------------------------------------

function buildMcpServer() {
  const server = new McpServer({
    name: "uk-realty-zoho-crm",
    version: "1.0.0"
  });

  server.tool(
    "upsert_celestique_lead",

    "Create or update a UK Realty residential project enquiry in Zoho CRM. Supports all UK Realty projects and general enquiries. Search/deduplicate by the customer's unique Mobile field. Only call after explicit consent to UK Realty sales follow-up. Always pass the WhatsApp number in international format and never invent missing customer details.",

    {
      full_name: z.string().min(2).describe(
        "Customer's name as provided in the conversation"
      ),

      mobile: z.string().min(8).describe(
        "Customer WhatsApp mobile number including country calling code"
      ),

      email: z.string().email().optional().describe(
        "Customer email, only if supplied"
      ),

      project_name: z.enum([
        "UK Celestique Gardens",
        "UK Raya",
        "UK Iona",
        "UK Luxecity",
        "UK Iridium",
        "Boulevard",
        "Not Selected"
      ]).optional().describe("Selected UK Realty project. Omit for a general enquiry when no project has been selected."),

      configuration: z.enum([
        "1 BHK",
        "2 BHK",
        "2.5 BHK",
        "3 BHK"
      ]).optional(),

      budget: z.string().optional(),

      purpose: z.enum([
        "Self-use",
        "Investment",
        "Not sure"
      ]).optional(),

      buying_timeline: z.string().optional(),

      preferred_visit_date: z.string().optional(),

      preferred_visit_time: z.string().optional(),

      customer_language: z.enum([
        "English",
        "Hindi",
        "Marathi"
      ]).optional(),

      consent: z.boolean().describe(
        "True only when the customer has explicitly agreed to sales follow-up"
      ),

      conversation_summary: z.string().max(3000).optional()
    },

    async (args) => {
      console.log(
        "[CRM TOOL] upsert_celestique_lead called"
      );

      record("tool_called", {
        project: args.project_name || null,
        consent: args.consent,
        mobile: maskMobile(args.mobile)
      });

      try {
        console.log(
          "[CRM TOOL] Starting Zoho CRM upsert"
        );

        const saved = await zohoUpsertLead(args);

        record("zoho_success", {
          action: saved.action,
          lead_id: saved.lead_id
        });

        console.log(
          "[CRM TOOL] Zoho CRM operation successful"
        );

        console.log(
          "[CRM TOOL] Action:",
          saved.action
        );

        console.log(
          "[CRM TOOL] Lead ID:",
          saved.lead_id
        );

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(saved)
            }
          ]
        };

      } catch (error) {
        const errorMessage =
          error instanceof Error
            ? error.message
            : "Unknown integration error";

        record("zoho_failed", { error: errorMessage });

        console.error(
          "[CRM TOOL] Zoho CRM operation failed:",
          errorMessage
        );

        return {
          isError: true,
          content: [
            {
              type: "text",
              text: errorMessage
            }
          ]
        };
      }
    }
  );

  return server;
}

// --------------------------------------------------
// 7. EXPRESS SERVER
// --------------------------------------------------

const app = express();

app.disable("x-powered-by");

app.use(
  express.json({
    limit: "1mb"
  })
);

// Log EVERY request (except health checks) so we can see what reaches the server

app.use((req, _res, next) => {
  if (req.path !== "/health") {
    console.log(
      `[REQUEST] ${new Date().toISOString()} ${req.method} ${req.originalUrl} ua=${req.headers["user-agent"] || "-"}`
    );
    record("request", { method: req.method, path: req.path });
  }
  next();
});

// Health check

app.get("/health", (_req, res) => {
  res.status(200).json({
    status: "ok",
    service: "uk-realty-zoho-mcp"
  });
});

// --------------------------------------------------
// 8. MCP REQUEST LOGGING
// --------------------------------------------------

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

  console.log(
    "[MCP REQUEST] Content-Type:",
    req.headers["content-type"] || "not provided"
  );

  next();
});

// --------------------------------------------------
// 9. MCP API KEY AUTHENTICATION
// --------------------------------------------------

app.use("/mcp", (req, res, next) => {
  const supplied = req.header("X-API-Key");

  if (
    !supplied ||
    supplied !== process.env.MCP_API_KEY
  ) {
    console.error(
      "[MCP AUTH] Authentication failed"
    );

    record("mcp_auth_failed");

    return res.status(401).json({
      error: "Unauthorized"
    });
  }

  console.log(
    "[MCP AUTH] Authentication successful"
  );

  next();
});

// --------------------------------------------------
// 10. MCP POST ENDPOINT
// --------------------------------------------------

app.post("/mcp", async (req, res) => {
  console.log(
    "[MCP] Processing incoming MCP request"
  );

  const mcp = buildMcpServer();

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined
  });

  res.on("close", () => {
    void transport.close();
    void mcp.close();
  });

  try {
    await mcp.connect(transport);

    await transport.handleRequest(
      req,
      res,
      req.body
    );

    console.log(
      "[MCP] Request processing completed"
    );

  } catch (error) {
    console.error(
      "[MCP] Request failed:",
      error instanceof Error
        ? error.message
        : "Unknown MCP error"
    );

    if (!res.headersSent) {
      res.status(500).json({
        error: "MCP request failed"
      });
    }
  }
});

// --------------------------------------------------
// 11. MCP GET ENDPOINT
// --------------------------------------------------

app.get("/mcp", (_req, res) => {
  res.setHeader("Allow", "POST");

  res.status(405).json({
    error: "Use MCP Streamable HTTP POST requests."
  });
});

// --------------------------------------------------
// 11b. DIAGNOSTIC ROUTES (all require X-API-Key)
// --------------------------------------------------

// What has this server received recently? (no customer data, mobiles masked)
app.get("/diagnostics/recent", diagAuth, (_req, res) => {
  res.json({ count: recentEvents.length, events: recentEvents.slice().reverse() });
});

// Can we reach Zoho? Checks token refresh and read access to Leads.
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

// Push a clearly fake lead through the SAME code path the agent uses.
// Add ?cleanup=true to delete it again. Use only a fake mobile: a real
// number that already exists in Zoho would be updated.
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

// --------------------------------------------------
// 12. START SERVER
// --------------------------------------------------

app.listen(PORT, "0.0.0.0", () => {
  console.log(
    `UK Realty Zoho MCP server listening on ${PORT}`
  );

  console.log(
    "[STARTUP] Zoho CRM integration configured"
  );

  console.log(
    "[STARTUP] MCP endpoint: /mcp"
  );
});
