import "dotenv/config";
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const requiredEnv = [
  "MCP_API_KEY",
  "ZOHO_CLIENT_ID",
  "ZOHO_CLIENT_SECRET",
  "ZOHO_REFRESH_TOKEN"
];
for (const key of requiredEnv) {
  if (!process.env[key]) {
    console.error(`Missing required environment variable: ${key}`);
    process.exit(1);
  }
}

const ACCOUNTS_URL = (process.env.ZOHO_ACCOUNTS_URL || "https://accounts.zoho.in").replace(/\/$/, "");
const API_DOMAIN = (process.env.ZOHO_API_DOMAIN || "https://www.zohoapis.in").replace(/\/$/, "");
const LEAD_SOURCE = process.env.ZOHO_LEAD_SOURCE || "WhatsApp AI Agent";
const PORT = Number(process.env.PORT || 3000);

let cachedAccessToken = null;
let accessTokenExpiresAt = 0;

function cleanPhone(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) {
    throw new Error("Provide the customer's WhatsApp number with country code (8–15 digits).");
  }
  return `+${digits}`;
}

function optionalField(target, envName, value) {
  const apiName = process.env[envName]?.trim();
  if (apiName && value !== undefined && value !== null && String(value).trim() !== "") {
    target[apiName] = value;
  }
}

async function getZohoAccessToken() {
  if (cachedAccessToken && Date.now() < accessTokenExpiresAt - 60_000) {
    return cachedAccessToken;
  }

  const form = new URLSearchParams({
    refresh_token: process.env.ZOHO_REFRESH_TOKEN,
    client_id: process.env.ZOHO_CLIENT_ID,
    client_secret: process.env.ZOHO_CLIENT_SECRET,
    grant_type: "refresh_token"
  });

  const response = await fetch(`${ACCOUNTS_URL}/oauth/v2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form
  });
  const data = await response.json();

  if (!response.ok || !data.access_token) {
    throw new Error(`Zoho token refresh failed (${response.status}): ${JSON.stringify(data)}`);
  }

  cachedAccessToken = data.access_token;
  accessTokenExpiresAt = Date.now() + (Number(data.expires_in || 3600) * 1000);
  return cachedAccessToken;
}

async function zohoUpsertLead(input) {
  const mobile = cleanPhone(input.mobile);
  const lastName = String(input.last_name || input.full_name || "").trim().split(/\s+/).slice(-1)[0];
  const firstName = String(input.first_name || input.full_name || "").trim().split(/\s+/).slice(0, -1).join(" ");

  if (!lastName) throw new Error("Customer name is required. Zoho Leads requires Last_Name.");
  if (input.consent !== true) {
    throw new Error("Customer consent is required before sending their details to the sales CRM.");
  }

  const descriptionLines = [
    "Project: Celestique Gardens, Goregaon East",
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

  if (firstName) record.First_Name = firstName;
  if (input.email) record.Email = String(input.email).trim();
  if (process.env.DEFAULT_COMPANY) record.Company = process.env.DEFAULT_COMPANY;

  // Optional custom fields are only populated after the real Zoho API names are configured.
  optionalField(record, "ZOHO_FIELD_PROJECT", "Celestique Gardens");
  optionalField(record, "ZOHO_FIELD_CONFIGURATION", input.configuration);
  optionalField(record, "ZOHO_FIELD_BUDGET", input.budget);
  optionalField(record, "ZOHO_FIELD_PURPOSE", input.purpose);
  optionalField(record, "ZOHO_FIELD_BUYING_TIMELINE", input.buying_timeline);
  optionalField(record, "ZOHO_FIELD_PREFERRED_VISIT_DATE", input.preferred_visit_date);
  optionalField(record, "ZOHO_FIELD_PREFERRED_VISIT_TIME", input.preferred_visit_time);
  optionalField(record, "ZOHO_FIELD_CUSTOMER_LANGUAGE", input.customer_language);
  optionalField(record, "ZOHO_FIELD_CUSTOMER_CONSENT", "Yes");

  const accessToken = await getZohoAccessToken();
  const response = await fetch(`${API_DOMAIN}/crm/v8/Leads/upsert`, {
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
  });

  const data = await response.json();
  if (!response.ok) {
    throw new Error(`Zoho CRM upsert failed (${response.status}): ${JSON.stringify(data)}`);
  }

  const result = data?.data?.[0];
  if (!result || result.status !== "success") {
    throw new Error(`Zoho did not confirm the lead save: ${JSON.stringify(data)}`);
  }

  return {
    success: true,
    action: result.action,
    lead_id: result.details?.id || null,
    duplicate_field: result.duplicate_field || null,
    message: result.message || "Zoho CRM confirmed the lead operation.",
    project: "Celestique Gardens",
    mobile
  };
}

function buildMcpServer() {
  const server = new McpServer({
    name: "uk-realty-zoho-crm",
    version: "1.0.0"
  });

  server.tool(
    "upsert_celestique_lead",
    "Create or update a Celestique Gardens enquiry in UK Realty Zoho CRM. Search/deduplicate by the customer's unique Mobile field. Only call after the customer has agreed to be contacted by UK Realty sales. Always pass the WhatsApp number in international format and never invent missing customer details.",
    {
      full_name: z.string().min(2).describe("Customer's name as provided in the conversation"),
      mobile: z.string().min(8).describe("Customer WhatsApp mobile number including country calling code"),
      email: z.string().email().optional().describe("Customer email, only if supplied"),
      configuration: z.enum(["1 BHK", "2 BHK", "3 BHK"]).optional(),
      budget: z.string().optional().describe("Budget as stated by the customer; preserve the customer's wording"),
      purpose: z.enum(["Self-use", "Investment", "Not sure"]).optional(),
      buying_timeline: z.string().optional(),
      preferred_visit_date: z.string().optional().describe("Requested date, not a confirmed booking"),
      preferred_visit_time: z.string().optional().describe("Requested time, not a confirmed booking"),
      customer_language: z.enum(["English", "Hindi", "Marathi"]).optional(),
      consent: z.boolean().describe("True only when the customer has explicitly agreed to sales follow-up"),
      conversation_summary: z.string().max(3000).optional()
    },
    async (args) => {
      try {
        const saved = await zohoUpsertLead(args);
        return {
          content: [{ type: "text", text: JSON.stringify(saved) }]
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: error instanceof Error ? error.message : "Unknown integration error" }]
        };
      }
    }
  );

  return server;
}

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));

app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok", service: "uk-realty-zoho-mcp" });
});

// Meta connector API-key authentication. Configure the same key in Meta's upsertApiKey call.
app.use("/mcp", (req, res, next) => {
  const supplied = req.header("X-API-Key");
  if (!supplied || supplied !== process.env.MCP_API_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
});

app.post("/mcp", async (req, res) => {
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
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("MCP request failed:", error);
    if (!res.headersSent) res.status(500).json({ error: "MCP request failed" });
  }
});

app.get("/mcp", (_req, res) => {
  res.setHeader("Allow", "POST");
  res.status(405).json({ error: "Use MCP Streamable HTTP POST requests." });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`UK Realty Zoho MCP server listening on ${PORT}`);
});
