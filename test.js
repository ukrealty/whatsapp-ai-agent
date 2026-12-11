import http from "node:http";
import assert from "node:assert/strict";
let exists = false, put;
const mock = http.createServer((q, r) => {
  let b = ""; q.on("data", c => (b += c)); q.on("end", () => {
    const send = j => r.end(JSON.stringify(j));
    if (q.url.startsWith("/oauth")) return send({ access_token: "t", expires_in: 3600 });
    if (q.method === "POST") {
      if (exists) return send({ data: [{ code: "DUPLICATE_DATA", details: { api_name: "Mobile", id: "1" } }] });
      exists = true; return send({ data: [{ code: "SUCCESS" }] });
    }
    if (q.method === "GET") return send({ data: [{ Description: "old note" }] });
    put = JSON.parse(b).data[0]; send({ data: [{ code: "SUCCESS" }] });
  });
}).listen(4010);
Object.assign(process.env, { MCP_API_KEY: "k".repeat(40), ZOHO_CLIENT_ID: "a", ZOHO_CLIENT_SECRET: "b",
  ZOHO_REFRESH_TOKEN: "c", ZOHO_ACCOUNTS_URL: "http://localhost:4010", ZOHO_API_DOMAIN: "http://localhost:4010", PORT: "4011" });
await import("./server.js");
const call = async (args, key = "k".repeat(40), method = "tools/call") => {
  const r = await fetch("http://localhost:4011/mcp", { method: "POST",
    headers: { "x-api-key": key, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: args ? { name: "upsert_celestique_lead", arguments: args } : {} }) });
  return { status: r.status, body: await r.json() };
};
const result = async a => JSON.parse((await call(a)).body.result.content[0].text);
const lead = { full_name: "Asha Patil", mobile: "98765 43210", consent: true };
assert.equal((await call(null, "bad", "tools/list")).status, 401);
assert.equal((await call(null, undefined, "tools/list")).body.result.tools.length, 1);
assert.equal((await result({ ...lead, consent: false })).success, false);
assert.equal((await result({ ...lead, mobile: "12345" })).success, false);
assert.equal((await result({ ...lead, full_name: "Customer" })).success, false);
assert.equal(exists, false);
assert.equal((await result(lead)).action, "insert");
assert.equal((await result({ ...lead, budget: "1.2 Cr" })).action, "update");
assert.ok(put.Description.startsWith("old note") && !put.Lead_Source && put.Mobile === "+919876543210");
console.log("ALL TESTS PASSED"); process.exit(0);
