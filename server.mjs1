// Name + mobile + consent gate. Runs BEFORE any AI call.
// Sessions are in memory: use a database in production.
const sessions = new Map();

const NOT_NAME = /\b(hi|hello|hey|yes|no|ok|okay|sure|thanks|book|site|visit|appointment|price|brochure|bhk|flat|home|celestique|luxe?city|iona|raya|iridium|boulevard|andheri|goregaon|kandivali|call|callback|details|want|need|today|tomorrow)\b/i;

function findMobile(text) {
  const m = text.match(/\+?\d[\d\s-]{8,16}\d/);
  if (!m) return null;
  const raw = m[0].replace(/[\s-]/g, '');
  const d = raw.replace('+', '');
  let mobile = null;
  if (/^[6-9]\d{9}$/.test(d)) mobile = '+91' + d;
  else if (/^91[6-9]\d{9}$/.test(d)) mobile = '+' + d;
  else if (raw.startsWith('+') && !d.startsWith('91') && d.length <= 15) mobile = '+' + d;
  return mobile && { mobile, matched: m[0] };
}

function findName(text) {
  const t = text
    .replace(/\b(my name is|i am|name|mobile|number|no\.)(?=\W|$)/gi, ' ')
    .replace(/[,:;\-]/g, ' ').replace(/\s+/g, ' ').trim();
  const ok = /^[\p{L}\p{M}][\p{L}\p{M} .']{1,59}$/u.test(t) && !NOT_NAME.test(t);
  return ok ? t : null;
}

// Returns { reply } to send as is, or { pass: true, lead, saveLead } for the AI.
export function gate(waId, text = '') {
  const s = sessions.get(waId) ?? { asked: false };
  sessions.set(waId, s);

  if (s.consent !== undefined) return { pass: true, lead: s, saveLead: false };

  if (s.name && s.mobile) {
    const answer = text.trim().toLowerCase().replace(/[.!]+$/, '');
    if (/^(yes|yes please|sure|i agree|haan|ho)$/.test(answer)) s.consent = true;
    else if (/^(no|nahi|nako)$/.test(answer)) s.consent = false;
    else return { reply: 'May I share your details with our UK Realty sales team? Please reply Yes or No.' };
    return { pass: true, lead: s, saveLead: s.consent };
  }

  const found = findMobile(text);
  if (found) s.mobile = found.mobile;
  if (s.asked) {
    const name = findName(found ? text.replace(found.matched, ' ') : text);
    if (name) s.name = name;
  }

  if (!s.asked && !(s.name && s.mobile)) {
    s.asked = true;
    return { reply: 'Welcome to UK Realty! Please share your Name and Mobile Number so I can help you.' };
  }
  if (!s.name && !s.mobile) return { reply: 'Please type your Name and 10-digit Mobile Number to continue.' };
  if (!s.name) return { reply: 'Thank you. Please type your Name.' };
  if (!s.mobile) return { reply: `Thanks, ${s.name}. Please type your 10-digit Mobile Number.` };
  return { reply: 'May I share your details with our UK Realty sales team? Please reply Yes or No.' };
}
