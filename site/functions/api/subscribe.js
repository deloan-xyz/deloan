// Cloudflare Pages Function: POST /api/subscribe stores a signup in D1.
// Bind a D1 database as DB (schema in schema.sql). Nothing else is needed.
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;
const ADDR = /^g1[02-9ac-hj-np-z]{38}$/;
const TOPICS = new Set(["lend", "borrow", "lp", "season", "build"]);

const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// Only the site's own pages may post (W4): a plain HTML form cannot send a
// JSON content type, a cross-site script that does needs a CORS preflight
// that is never granted, and a browser's Origin must be this site.
function sameSite(request) {
  const ctype = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const origin = request.headers.get("origin");
  return ctype === "application/json" && (origin === null || origin === new URL(request.url).origin);
}

export async function onRequestPost({ request, env }) {
  if (!sameSite(request)) return reply(403, { error: "origin" });
  if ((request.headers.get("content-length") | 0) > 4096) return reply(413, { error: "too large" });
  let d;
  try { d = await request.json(); } catch { return reply(400, { error: "bad json" }); }
  if (d.company) return reply(200, { ok: true }); // honeypot: bots fill hidden fields
  const email = String(d.email || "").trim().toLowerCase();
  const address = String(d.address || "").trim().toLowerCase();
  const topics = Array.isArray(d.topics) ? d.topics.filter((t) => TOPICS.has(t)).slice(0, 5) : [];
  if (!EMAIL.test(email)) return reply(400, { error: "email" });
  if (address && !ADDR.test(address)) return reply(400, { error: "address" });
  if (d.source === "join" && !d.consentAt) return reply(400, { error: "consent" });
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO signups (email, address, topics, source, consent_at, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
     ON CONFLICT(email) DO UPDATE SET
       address = COALESCE(NULLIF(excluded.address, ''), signups.address),
       topics = CASE WHEN excluded.topics = '[]' THEN signups.topics ELSE excluded.topics END,
       consent_at = COALESCE(excluded.consent_at, signups.consent_at),
       updated_at = excluded.updated_at`
  ).bind(email, address, JSON.stringify(topics), String(d.source || "").slice(0, 16), d.consentAt ? now : null, now).run();
  return reply(200, { ok: true });
}

export const onRequest = () => reply(405, { error: "POST only" });
