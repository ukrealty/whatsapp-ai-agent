import express from "express";
import crypto from "node:crypto";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const env = process.env;
for (const k of ["MCP_API_KEY","ZOHO_CLIENT_ID","ZOHO_CLIENT_SECRET","ZOHO_REFRESH_TOKEN"])
  if (!env[k]) { console.error(`Missing env var ${k}`); process.exit(1); }
if (env.MCP_API_KEY.length < 32) { console.error("MCP_API_KEY must be 32+ characters"); process.exit(1); }
const ACCOUNTS = env.ZOHO_ACCOUNTS_URL || "https://accounts.zoho.in";
const API = `${env.ZOHO_API_DOMAIN || "https://www.zohoapis.in"}/crm/v8/Leads`;

let token, expires = 0, pending;
async function refresh() {
  const r = await fetch(`${ACCOUNTS}/oauth/v2/token`, { method: "POST", signal: AbortSignal.timeout(8000),
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: env.ZOHO_CLIENT_ID,
      client_secret: env.ZOHO_CLIENT_SECRET, refresh_token: env.ZOHO_REFRESH_TOKEN }) });
  const j = await r.json();
  if (!j.access_token) throw new Error(`Zoho OAuth failed: ${j.error || r.status}`);
  token = j.access_token;
  expires = Date.now() + ((j.expires_in || 3600) - 120) * 1000;
}
async function zoho(method, path, body, attempt = 0) {
  if (!token || Date.now() >= expires) await (pending ??= refresh().finally(() => (pending = null)));
  let r;
  try {
    r = await fetch(API + path, { method, signal: AbortSignal.timeout(8000),
      headers: { Authorization: `Zoho-oauthtoken ${token}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body) });
  } catch (e) {
    if (attempt < 1) return zoho(method, path, body, attempt + 1);
    throw e;
  }
  if (attempt < 1 && (r.status === 401 || r.status === 429 || r.status >= 500)) {
    if (r.status === 401) token = null;
    else await new Promise(s => setTimeout(s, 1000));
    return zoho(method, path, body, attempt + 1);
  }
  const j = await r.json().catch(() => ({}));
  return j.data?.[0] ?? { code: j.code || `HTTP_${r.status}` };
}

export function normalizeMobile(raw) {
  let d = String(raw).replace(/[\s\-()]/g, "");
  d = d.replace(/^\+91/, "").replace(/^0/, "");
  if (/^91\d{10}$/.test(d)) d = d.slice(2);
  return /^[6-9]\d{9}$/.test(d) ? `+91${d}` : null;
}

async function saveLead(a) {
  if (a.consent !== true) throw new Error("CONSENT_REQUIRED");
  const name = a.full_name.trim().replace(/\s+/g, " ");
  if (!/\p{L}{2}/u.test(name) || /^(customer|user|unknown|test|na|whatsapp user)$/i.test(name))
    throw new Error("INVALID_NAME: ask the customer for their full name");
  const mobile = normalizeMobile(a.mobile);
  if (!mobile) throw new Error("INVALID_MOBILE: ask for a valid 10-digit mobile number");

  const parts = name.split(" ");
  const last = parts.pop();
  const rec = { Last_Name: last.slice(0, 80), Mobile: mobile };
  if (parts.length) rec.First_Name = parts.join(" ").slice(0, 40);
  if (a.email) rec.Email = a.email;
  const keys = ["project_name","configuration","budget","purpose","buying_timeline",
    "preferred_visit_date","preferred_visit_time","customer_language","conversation_summary"];
  for (const k of keys) {
    const field = env[`ZOHO_FIELD_${k.toUpperCase()}`];
    if (field && a[k]) rec[field] = a[k];
  }
  const note = ["WhatsApp AI Agent (consent: yes)", ...keys.filter(k => a[k]).map(k => `${k}: ${a[k]}`)].join("\n");

  // Insert first. Lead_Source and Company are set only on new leads.
  let res = await zoho("POST", "", { data: [{ ...rec, Description: note,
    Lead_Source: env.ZOHO_LEAD_SOURCE || "WhatsApp AI Agent",
    Company: env.DEFAULT_COMPANY || "Individual" }] });
  if (res.code === "SUCCESS") return "insert";

  const id = res.details?.duplicate_record?.id ?? res.details?.id;
  if (res.code !== "DUPLICATE_DATA" || !id)
    throw new Error(`ZOHO_${res.code} ${res.details?.api_name ?? ""}`);
  const old = (await zoho("GET", `/${id}?fields=Description`)).Description || "";
  const Description = old.includes(note) ? old : [old, note].filter(Boolean).join("\n\n").slice(-32000);
  res = await zoho("PUT", `/${id}`, { data: [{ ...rec, Description }] });
  if (res.code !== "SUCCESS") throw new Error(`ZOHO_${res.code} ${res.details?.api_name ?? ""}`);
  return "update";
}

const text = z.string().max(500).optional();
const schema = {
  full_name: z.string().min(2).max(120).describe("Name the customer typed. Never guess."),
  mobile: z.string().describe("Indian mobile, e.g. +919876543210"),
  consent: z.boolean().describe("true only after an explicit Yes"),
  email: z.string().email().optional(),
  project_name: z.enum(["UK Celestique Gardens","UK Raya","UK Iona","UK Luxecity","UK Iridium","Boulevard"]).optional(),
  configuration: z.enum(["1 BHK","2 BHK","2.5 BHK","3 BHK"]).optional(),
  purpose: z.enum(["Self-use","Investment","Not sure"]).optional(),
  customer_language: z.enum(["English","Hindi","Marathi"]).optional(),
  budget: text, buying_timeline: text, preferred_visit_date: text,
  preferred_visit_time: text, conversation_summary: text
};

function buildServer() {
  const s = new McpServer({ name: "uk-realty-zoho", version: "1.0.0" });
  s.registerTool("upsert_celestique_lead", {
    description: "Save or update a consented UK Realty enquiry (any project) in Zoho CRM. Needs the customer's full name, mobile and explicit consent.",
    inputSchema: schema
  }, async a => {
    let out;
    try { out = { success: true, action: await saveLead(a) }; }
    catch (e) { console.error("lead_failed", e.message); out = { success: false, error: e.message }; }
    if (out.success) console.log("lead_saved", out.action);
    return { content: [{ type: "text", text: JSON.stringify(out) }], isError: !out.success };
  });
  return s;
}

const app = express();
app.get("/health", (_q, r) => r.json({ status: "ok" }));
const hash = v => crypto.createHash("sha256").update(v).digest();
app.use("/mcp", (q, r, next) =>
  crypto.timingSafeEqual(hash(q.get("x-api-key") || ""), hash(env.MCP_API_KEY)) ? next() : r.status(401).json({ error: "unauthorized" }));
app.post("/mcp", express.json({ limit: "32kb" }), async (q, r) => {
  const server = buildServer();
  const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  r.on("close", () => { t.close(); server.close(); });
  try { await server.connect(t); await t.handleRequest(q, r, q.body); }
  catch (e) { console.error("mcp_error", e.message); if (!r.headersSent) r.status(500).json({ error: "server_error" }); }
});
app.all("/mcp", (_q, r) => r.status(405).end());
app.listen(env.PORT || 3000, () => console.log("MCP server ready"));
