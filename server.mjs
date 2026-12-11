import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

const env = (k, d = '') => (process.env[k] ?? d).trim();
const PORT = Number(env('PORT', '3000'));
const MCP_API_KEY = env('MCP_API_KEY');
const ACCOUNTS_URL = env('ZOHO_ACCOUNTS_URL', 'https://accounts.zoho.in');
const API_DOMAIN = env('ZOHO_API_DOMAIN', 'https://www.zohoapis.in');
const LEAD_SOURCE = env('ZOHO_LEAD_SOURCE', 'WhatsApp AI Agent');
const DEFAULT_COMPANY = env('DEFAULT_COMPANY');

// Optional Zoho custom-field API names (blank = value goes in Description only)
const CUSTOM = {
  project: env('ZOHO_FIELD_PROJECT'),
  configuration: env('ZOHO_FIELD_CONFIGURATION'),
  budget: env('ZOHO_FIELD_BUDGET'),
  purpose: env('ZOHO_FIELD_PURPOSE'),
  buying_timeline: env('ZOHO_FIELD_BUYING_TIMELINE'),
  preferred_visit_date: env('ZOHO_FIELD_PREFERRED_VISIT_DATE'),
  preferred_visit_time: env('ZOHO_FIELD_PREFERRED_VISIT_TIME'),
  customer_language: env('ZOHO_FIELD_CUSTOMER_LANGUAGE'),
  consent: env('ZOHO_FIELD_CUSTOMER_CONSENT'),
};

// ---------- Zoho OAuth (cached access token) ----------
let token = { value: null, expiresAt: 0 };

async function getAccessToken() {
  if (token.value && Date.now() < token.expiresAt - 60_000) return token.value;
  for (const k of ['ZOHO_CLIENT_ID', 'ZOHO_CLIENT_SECRET', 'ZOHO_REFRESH_TOKEN']) {
    if (!env(k)) throw new Error(`Missing env var ${k}`);
  }
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: env('ZOHO_CLIENT_ID'),
    client_secret: env('ZOHO_CLIENT_SECRET'),
    refresh_token: env('ZOHO_REFRESH_TOKEN'),
  });
  const res = await fetch(`${ACCOUNTS_URL}/oauth/v2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params,
    signal: AbortSignal.timeout(10_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`Zoho token refresh failed: ${data.error || res.status}`);
  }
  token = { value: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 };
  return token.value;
}

// ---------- Helpers ----------
function normaliseMobile(input) {
  const d = String(input ?? '').replace(/[\s\-().]/g, '').replace(/^\+/, '');
  if (/^[6-9]\d{9}$/.test(d)) return '+91' + d;
  if (/^91[6-9]\d{9}$/.test(d)) return '+' + d;
  if (/^0[6-9]\d{9}$/.test(d)) return '+91' + d.slice(1);
  return null;
}

function splitName(full) {
  const parts = String(full).trim().replace(/\s+/g, ' ').split(' ');
  if (parts.length === 1) return { Last_Name: parts[0] };
  return { First_Name: parts.slice(0, -1).join(' '), Last_Name: parts[parts.length - 1] };
}

const mask = (m) => m.slice(0, -4).replace(/\d/g, '*') + m.slice(-4);

// ---------- MCP tool ----------
const leadShape = {
  full_name: z.string().min(2).max(80).describe('Customer full name as they gave it'),
  mobile: z.string().describe('10-digit Indian mobile, optionally with +91'),
  consent: z.boolean().describe('true only if the customer explicitly agreed to share details with UK Realty sales'),
  project: z.string().max(80).optional().describe('Project of interest, default UK Celestique Gardens'),
  email: z.string().email().optional(),
  configuration: z.string().max(60).optional().describe('e.g. 2 BHK'),
  budget: z.string().max(80).optional(),
  purpose: z.string().max(60).optional().describe('Self-use or Investment'),
  buying_timeline: z.string().max(60).optional(),
  preferred_visit_date: z.string().max(40).optional(),
  preferred_visit_time: z.string().max(40).optional(),
  customer_language: z.string().max(30).optional(),
  lead_status: z.enum(['Hot', 'Warm', 'Cold']).optional(),
  conversation_summary: z.string().max(1000).optional(),
};

function buildServer() {
  const server = new McpServer({ name: 'uk-realty-zoho-crm', version: '1.1.0' });

  server.tool(
    'upsert_celestique_lead',
    'Create or update a consented UK Realty property enquiry in Zoho CRM Leads (deduplicated by mobile). Only call after the customer has given name, mobile and explicit consent. Never invent values.',
    leadShape,
    async (a) => {
      const fail = (message) => ({
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ success: false, error: message }) }],
      });

      if (a.consent !== true) return fail('Customer consent is required before saving the lead.');
      const mobile = normaliseMobile(a.mobile);
      if (!mobile) return fail('Invalid mobile number. Ask the customer for a valid 10-digit number.');

      const project = a.project || 'UK Celestique Gardens';
      const lines = [
        `Project: ${project}`,
        a.configuration && `Configuration: ${a.configuration}`,
        a.budget && `Budget: ${a.budget}`,
        a.purpose && `Purpose: ${a.purpose}`,
        a.buying_timeline && `Timeline: ${a.buying_timeline}`,
        a.preferred_visit_date && `Preferred visit date: ${a.preferred_visit_date}`,
        a.preferred_visit_time && `Preferred visit time: ${a.preferred_visit_time}`,
        a.customer_language && `Language: ${a.customer_language}`,
        a.lead_status && `Lead status: ${a.lead_status}`,
        'Consent to share details: Yes',
        a.conversation_summary && `Summary: ${a.conversation_summary}`,
      ].filter(Boolean);

      const record = {
        ...splitName(a.full_name),
        Mobile: mobile,
        Lead_Source: LEAD_SOURCE,
        Description: lines.join('\n'),
      };
      if (a.email) record.Email = a.email;
      if (DEFAULT_COMPANY) record.Company = DEFAULT_COMPANY;
      for (const [key, apiName] of Object.entries(CUSTOM)) {
        if (!apiName) continue;
        const v = key === 'consent' ? true : key === 'project' ? project : a[key];
        if (v !== undefined && v !== '') record[apiName] = v;
      }

      try {
        const accessToken = await getAccessToken();
        const res = await fetch(`${API_DOMAIN}/crm/v8/Leads/upsert`, {
          method: 'POST',
          headers: {
            Authorization: `Zoho-oauthtoken ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ data: [record], duplicate_check_fields: ['Mobile'] }),
          signal: AbortSignal.timeout(15_000),
        });
        const body = await res.json().catch(() => ({}));
        const row = body?.data?.[0];

        if (res.status === 401) token = { value: null, expiresAt: 0 };
        if (!res.ok || !row || row.status !== 'success') {
          console.error('Zoho upsert failed', { http: res.status, code: row?.code, message: row?.message, mobile: mask(mobile) });
          return fail(`Zoho rejected the lead (${row?.code || res.status}${row?.message ? ': ' + row.message : ''}).`);
        }

        console.log('Lead upserted', { action: row.action, id: row.details?.id, mobile: mask(mobile) });
        return {
          content: [{ type: 'text', text: JSON.stringify({ success: true, action: row.action, id: row.details?.id }) }],
        };
      } catch (err) {
        console.error('Zoho call error', { message: err.message, mobile: mask(mobile) });
        return fail('CRM temporarily unavailable.');
      }
    },
  );

  return server;
}

// ---------- HTTP app ----------
const app = express();
app.use(express.json({ limit: '256kb' }));

app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'uk-realty-zoho-mcp', time: new Date().toISOString() }));
app.get('/', (_req, res) => res.json({ service: 'uk-realty-zoho-mcp', mcp: '/mcp', health: '/health' }));

function requireKey(req, res, next) {
  if (!MCP_API_KEY) return res.status(500).json({ error: 'Server API key not configured' });
  const given = Buffer.from(String(req.get('x-api-key') ?? ''));
  const want = Buffer.from(MCP_API_KEY);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// Stateless Streamable HTTP: a fresh server + transport per request
app.post('/mcp', requireKey, async (req, res) => {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('MCP error', err.message);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  }
});

const notAllowed = (_req, res) =>
  res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
app.get('/mcp', notAllowed);
app.delete('/mcp', notAllowed);

app.listen(PORT, () => console.log(`uk-realty-zoho-mcp listening on ${PORT}`));
