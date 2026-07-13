// googleSheets.js — Google Sheets API access via service-account JWT (RS256)
// Used for: menu lookup (search_menu) and Operations sheet logging (log_operations_sheet)

function b64url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function pemToArrayBuffer(pem) {
  const cleaned = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\\n/g, "")
    .replace(/\s/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

async function getGoogleAccessToken(env) {
  const cacheKey = "google_access_token";
  const cached = await env.CALL_STATE.get(cacheKey);
  if (cached) return cached;

  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(env.GOOGLE_PRIVATE_KEY),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const now = Math.floor(Date.now() / 1000);
  const encoder = new TextEncoder();
  const header = b64url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = b64url(encoder.encode(JSON.stringify({
    iss:   env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    scope: "https://www.googleapis.com/auth/spreadsheets",
    aud:   "https://oauth2.googleapis.com/token",
    iat:   now,
    exp:   now + 3600,
  })));

  const signingInput = `${header}.${claims}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(signingInput));
  const jwt = `${signingInput}.${b64url(new Uint8Array(signature))}`;

  const resp = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  const data = await resp.json();
  if (!resp.ok || !data.access_token) throw new Error(`Google auth error: ${JSON.stringify(data)}`);

  await env.CALL_STATE.put(cacheKey, data.access_token, { expirationTtl: (data.expires_in || 3600) - 60 });
  return data.access_token;
}

export async function sheetsGetValues(env, spreadsheetId, range) {
  const token = await getGoogleAccessToken(env);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(range)}`;
  const resp = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const data = await resp.json();
  if (!resp.ok) throw new Error(`Sheets read error: ${JSON.stringify(data)}`);
  return data.values || [];
}

export async function sheetsAppendRow(env, spreadsheetId, range, rowValues) {
  const token = await getGoogleAccessToken(env);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(range)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ values: [rowValues] }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(`Sheets append error: ${JSON.stringify(data)}`);
  return data;
}

export async function sheetsUpdateValue(env, spreadsheetId, range, value) {
  const token = await getGoogleAccessToken(env);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`;
  const resp = await fetch(url, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ values: [[value]] }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(`Sheets update error: ${JSON.stringify(data)}`);
  return data;
}

function parsePriceGbp(raw) {
  if (!raw) return null;
  const m = String(raw).match(/([0-9]+)[.:]([0-9]{2})|([0-9]+)/);
  if (!m) return null;
  if (m[1] !== undefined) return parseFloat(`${m[1]}.${m[2]}`);
  return parseFloat(m[3]);
}

export async function searchMenu(env, query) {
  const cacheKey = "menu_cache_v1";
  let rows;
  const cached = await env.CALL_STATE.get(cacheKey);
  if (cached) {
    rows = JSON.parse(cached);
  } else {
    const sheetName = env.MENU_SHEET_NAME || "Sheet1";
    rows = await sheetsGetValues(env, env.MENU_SHEET_ID, `${sheetName}!A2:E500`);
    await env.CALL_STATE.put(cacheKey, JSON.stringify(rows), { expirationTtl: 300 });
  }

  const q = (query || "").trim().toLowerCase();
  if (!q) return { found: false };

  let exact = null;
  let partial = null;

  for (const row of rows) {
    const [item, category, priceRaw, availableRaw, aliasesRaw] = row;
    if (!item) continue;
    const nameLc = item.toLowerCase();
    const aliasList = (aliasesRaw || "")
      .split(",")
      .map((a) => a.trim().toLowerCase())
      .filter(Boolean);

    if (nameLc === q || aliasList.includes(q)) {
      exact = { item, category, priceRaw, availableRaw };
      break;
    }
    if (!partial && (nameLc.includes(q) || q.includes(nameLc) || aliasList.some((a) => a.includes(q)))) {
      partial = { item, category, priceRaw, availableRaw };
    }
  }

  const match = exact || partial;
  if (!match) return { found: false };

  const price = parsePriceGbp(match.priceRaw);
  const available = !/^no/i.test(match.availableRaw || "");

  return {
    found: true,
    item: match.item,
    category: match.category || "",
    priceGbp: price,
    available,
  };
}
