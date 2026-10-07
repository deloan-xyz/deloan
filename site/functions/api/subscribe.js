// Cloudflare Pages Function: POST /api/subscribe stores a signup in D1.
// Bind a D1 database as DB (schema in schema.sql). Nothing else is needed.
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;
const ADDR = /^g1[02-9ac-hj-np-z]{38}$/;
const X = /^@[A-Za-z0-9_]{1,15}$/;
const INTERESTS = new Set(["lend", "borrow", "lp", "season", "build"]);

const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export async function onRequestPost({ request, env }) {
  if ((request.headers.get("content-length") | 0) > 4096) return reply(413, { error: "too large" });
  let d;
  try { d = await request.json(); } catch { return reply(400, { error: "bad json" }); }
  if (d.company) return reply(200, { ok: true }); // honeypot: bots fill hidden fields
  const email = String(d.email || "").trim().toLowerCase();
  const x = String(d.x || "").trim();
  const address = String(d.address || "").trim().toLowerCase();
  const interests = Array.isArray(d.interests) ? d.interests.filter((i) => INTERESTS.has(i)).slice(0, 5) : [];
  if (!EMAIL.test(email)) return reply(400, { error: "email" });
  if (x && !X.test(x)) return reply(400, { error: "x" });
  if (address && !ADDR.test(address)) return reply(400, { error: "address" });
  if (d.source === "join" && !d.consentAt) return reply(400, { error: "consent" });
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO signups (email, x, address, interests, source, consent_at, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
     ON CONFLICT(email) DO UPDATE SET
       x = COALESCE(NULLIF(excluded.x, ''), signups.x),
       address = COALESCE(NULLIF(excluded.address, ''), signups.address),
       interests = CASE WHEN excluded.interests = '[]' THEN signups.interests ELSE excluded.interests END,
       consent_at = COALESCE(excluded.consent_at, signups.consent_at),
       updated_at = excluded.updated_at`
  ).bind(email, x, address, JSON.stringify(interests), String(d.source || "").slice(0, 16), d.consentAt ? now : null, now).run();
  return reply(200, { ok: true });
}

export const onRequest = () => reply(405, { error: "POST only" });
