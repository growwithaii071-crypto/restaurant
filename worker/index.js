// Heart of Foodies Voice Agent
// Twilio (inbound calls + SMS) + OpenAI (function-calling) + Stripe + PrintNode + Google Sheets
// UK phone ordering & booking assistant

import {
  SYSTEM_PROMPT,
  TOOLS,
  OPENING_LINE,
  FAREWELL,
  CANT_HEAR,
  NO_RESPONSE,
  STILL_THERE,
  AI_ERROR,
  END_PHRASES,
} from "../scripts/restaurantScript.js";

import { sheetsAppendRow, sheetsUpdateValue, sheetsGetValues, searchMenu } from "./googleSheets.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-API-Key",
};

const VOICE = "Google.en-GB-Neural2-D";
const LANG  = "en-GB";

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    if (url.pathname === "/twilio/answer"      && request.method === "POST") return handleCallStart(request, env);
    if (url.pathname === "/twilio/gather"      && request.method === "POST") return handleGather(request, env, ctx);
    if (url.pathname === "/twilio/status"      && request.method === "POST") return handleCallEnd(request, env);
    if (url.pathname === "/api/call/outbound"  && request.method === "POST") return handleOutboundCall(request, env);
    if (url.pathname === "/order-success"                                ) return textResponse("Payment received — thank you!");
    if (url.pathname === "/order-cancelled"                               ) return textResponse("Payment was not completed.");
    if (url.pathname === "/health") return jsonResponse({ status: "ok", service: "Heart of Foodies Voice Agent" });
    if (url.pathname === "/debug/sms"          && request.method === "GET")  return handleDebugSms(request, env);
    if (url.pathname === "/debug/sheet"        && request.method === "GET")  return handleDebugSheet(request, env);

    return new Response("Not Found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(pollOutboundCallSheet(env));
  },
};

// ════════════════════════════════════════════════════════════════════════════
// OUTBOUND CALL SHEET POLLING (Cron trigger, every minute)
// Columns: A=Name, B=Phone (digits w/ country code), C=Reason, D=Status, E=LastCalledAt
// ════════════════════════════════════════════════════════════════════════════

async function pollOutboundCallSheet(env) {
  if (!env.OUTBOUND_SHEET_ID) return;

  let rows;
  try {
    rows = await sheetsGetValues(env, env.OUTBOUND_SHEET_ID, `${env.OUTBOUND_SHEET_NAME}!A2:E1000`);
  } catch (e) {
    console.log("Outbound sheet read error:", e.message);
    return;
  }

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const status = (row[3] || "").trim().toLowerCase();
    if (status !== "start") continue;

    const rowNumber = i + 2; // +2: header row + 0-index offset
    const name = row[0] || "";
    const digitsOnly = String(row[1] || "").replace(/\D/g, "");
    const reason = row[2] || "";
    const range = `${env.OUTBOUND_SHEET_NAME}!D${rowNumber}`;

    if (digitsOnly.length < 8 || digitsOnly.length > 15) {
      await sheetsUpdateValue(env, env.OUTBOUND_SHEET_ID, range, "Error: phone must be digits with country code, e.g. 918630489249").catch(() => {});
      continue;
    }

    try {
      const result = await placeOutboundCall(env, env.WORKER_URL, {
        phone_number: "+" + digitsOnly,
        name, reason,
        sheet_id: env.OUTBOUND_SHEET_ID,
        sheet_name: env.OUTBOUND_SHEET_NAME,
        row: rowNumber,
      });

      if (result.success) {
        await sheetsUpdateValue(env, env.OUTBOUND_SHEET_ID, range, "Calling");
        await sheetsUpdateValue(env, env.OUTBOUND_SHEET_ID, `${env.OUTBOUND_SHEET_NAME}!E${rowNumber}`, new Date().toISOString());
      } else {
        await sheetsUpdateValue(env, env.OUTBOUND_SHEET_ID, range, `Error: ${result.error}`);
      }
    } catch (e) {
      await sheetsUpdateValue(env, env.OUTBOUND_SHEET_ID, range, `Error: ${e.message}`).catch(() => {});
    }
  }
}

// ════════════════════════════════════════════════════════════════════════════
// TWILIO VOICE ROUTES
// ════════════════════════════════════════════════════════════════════════════

async function handleCallStart(request, env) {
  const form      = await request.formData();
  const callSid   = form.get("CallSid") || "";
  const reqUrl    = new URL(request.url);
  const workerUrl = reqUrl.origin;

  const direction   = (form.get("Direction") || "inbound").toLowerCase();
  const callerPhone = direction.startsWith("inbound") ? (form.get("From") || "") : (form.get("To") || "");

  const name   = reqUrl.searchParams.get("name")   || "";
  const reason = reqUrl.searchParams.get("reason") || "";
  const openingLine = reason
    ? `Hi${name ? " " + name : ""}, this is Heart of Foodies calling you back about ${reason}. How can I help?`
    : OPENING_LINE;

  const state = {
    history: [
      { role: "system",    content: buildSystemContent(callerPhone) },
      { role: "assistant", content: openingLine },
    ],
  };
  await saveCallState(env, callSid, state);

  try {
    await env.DB.prepare(
      `INSERT INTO call_logs (call_sid, outcome, created_at) VALUES (?, 'initiated', datetime('now'))`
    ).bind(callSid).run();
  } catch (e) { console.log("call_logs insert error:", e.message); }

  return twiml(`
    <Say voice="${VOICE}" language="${LANG}">${sayDigitsClearly(escXml(openingLine))}</Say>
    <Gather input="speech" action="${workerUrl}/twilio/gather?callSid=${callSid}"
            method="POST" speechTimeout="2" speechModel="phone_call" language="${LANG}" timeout="10">
    </Gather>
    <Say voice="${VOICE}" language="${LANG}">${escXml(NO_RESPONSE)}</Say>
    <Hangup/>
  `);
}

async function handleOutboundCall(request, env) {
  const apiKey = request.headers.get("X-API-Key");
  if (!env.INTERNAL_API_KEY || apiKey !== env.INTERNAL_API_KEY) {
    return jsonResponse({ error: "Invalid authentication credentials" }, 401);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  if (!body.phone_number) return jsonResponse({ error: "phone_number is required" }, 400);

  const workerUrl = new URL(request.url).origin;
  const result = await placeOutboundCall(env, workerUrl, body);
  return jsonResponse(result, result.success ? 200 : 500);
}

async function placeOutboundCall(env, workerUrl, { phone_number, name, reason, sheet_id, sheet_name, row }) {
  const answerParams = new URLSearchParams();
  if (name)   answerParams.set("name", name);
  if (reason) answerParams.set("reason", reason);

  const answerUrl = `${workerUrl}/twilio/answer${answerParams.toString() ? "?" + answerParams.toString() : ""}`;
  const statusUrl = `${workerUrl}/twilio/status`;
  const twilioAuth = btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`);

  const form = new URLSearchParams();
  form.set("To",                   phone_number);
  form.set("From",                 env.TWILIO_PHONE_NUMBER);
  form.set("Url",                  answerUrl);
  form.set("Method",               "POST");
  form.set("StatusCallback",       statusUrl);
  form.set("StatusCallbackMethod", "POST");

  const resp = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Calls.json`,
    {
      method: "POST",
      headers: { Authorization: `Basic ${twilioAuth}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    }
  );
  const data = await resp.json();

  if (data.sid) {
    if (sheet_id && row) {
      try {
        await env.DB.prepare(`
          INSERT INTO outbound_calls (call_sid, sheet_id, sheet_name, row_number) VALUES (?, ?, ?, ?)
        `).bind(data.sid, sheet_id, sheet_name || "Sheet1", Number(row)).run();
      } catch (e) { console.log("outbound_calls insert error:", e.message); }
    }
    return { success: true, call_sid: data.sid };
  }
  return { success: false, error: data.message || "Twilio API error" };
}

async function handleGather(request, env, ctx) {
  const form       = await request.formData();
  const callSid    = form.get("CallSid") || new URL(request.url).searchParams.get("callSid") || "";
  const speechText = form.get("SpeechResult") || "";
  const confidence = parseFloat(form.get("Confidence") || "0");
  const workerUrl  = new URL(request.url).origin;

  let state = { history: [{ role: "system", content: buildSystemContent() }] };
  const loadedState = await getCallState(env, callSid);
  if (loadedState) state = loadedState;

  const turnCount = state.history.filter((m) => m.role === "user").length;
  if (turnCount === 0 && callSid) {
    try {
      await env.DB.prepare(`UPDATE call_logs SET outcome = 'in_progress' WHERE call_sid = ?`).bind(callSid).run();
    } catch (e) {}
  }

  if (!speechText || confidence < 0.3) {
    return twiml(`
      <Say voice="${VOICE}" language="${LANG}">${escXml(CANT_HEAR)}</Say>
      <Gather input="speech" action="${workerUrl}/twilio/gather?callSid=${callSid}"
              method="POST" speechTimeout="2" speechModel="phone_call" language="${LANG}" timeout="10">
      </Gather>
      <Hangup/>
    `);
  }

  state.history.push({ role: "user", content: speechText });

  if (END_PHRASES.some((p) => speechText.toLowerCase().includes(p))) {
    state.history.push({ role: "assistant", content: FAREWELL });
    try {
      await env.DB.prepare(
        `UPDATE call_logs SET outcome = 'completed', transcript = ? WHERE call_sid = ?`
      ).bind(JSON.stringify(state.history), callSid).run();
    } catch (e) {}
    await deleteCallState(env, callSid);
    return twiml(`<Say voice="${VOICE}" language="${LANG}">${escXml(FAREWELL)}</Say><Hangup/>`);
  }

  let agentReply = "";
  try {
    const { reply, messages } = await runAgentTurn(env, state.history, workerUrl, ctx);
    agentReply = reply || AI_ERROR;
    state.history = trimHistory(messages);
  } catch (e) {
    console.log("Agent turn error:", e.message);
    agentReply = AI_ERROR;
  }

  await saveCallState(env, callSid, state);

  if (isAgentFarewell(agentReply)) {
    try {
      await env.DB.prepare(
        `UPDATE call_logs SET outcome = 'completed', transcript = ? WHERE call_sid = ?`
      ).bind(JSON.stringify(state.history), callSid).run();
    } catch (e) {}
    await deleteCallState(env, callSid);
    return twiml(`<Say voice="${VOICE}" language="${LANG}">${sayDigitsClearly(escXml(agentReply))}</Say><Hangup/>`);
  }

  return twiml(`
    <Say voice="${VOICE}" language="${LANG}">${sayDigitsClearly(escXml(agentReply))}</Say>
    <Gather input="speech" action="${workerUrl}/twilio/gather?callSid=${callSid}"
            method="POST" speechTimeout="2" speechModel="phone_call" language="${LANG}" timeout="10">
    </Gather>
    <Say voice="${VOICE}" language="${LANG}">${escXml(STILL_THERE)}</Say>
    <Gather input="speech" action="${workerUrl}/twilio/gather?callSid=${callSid}"
            method="POST" speechTimeout="5" language="${LANG}" timeout="8">
    </Gather>
    <Hangup/>
  `);
}

function isAgentFarewell(reply) {
  const lower = (reply || "").toLowerCase();
  return [
    "have a great day", "have a wonderful day", "have a good day",
    "see you soon", "look forward to seeing you", "look forward to serving you",
    "thank you for calling", "thank you for your order", "thank you for booking",
    "goodbye", "bye for now",
  ].some((p) => lower.includes(p));
}

async function handleCallEnd(request, env) {
  const form     = await request.formData();
  const callSid  = form.get("CallSid")      || "";
  const status   = form.get("CallStatus")   || "completed";
  const duration = form.get("CallDuration") || "0";

  try {
    const loadedState = await getCallState(env, callSid);
    // If state is already gone, the call ended via our own farewell/hangup flow, which
    // already saved the real transcript — don't overwrite it with null here.
    if (loadedState) {
      await env.DB.prepare(
        `UPDATE call_logs SET outcome = ?, duration_seconds = ?, transcript = ? WHERE call_sid = ?`
      ).bind(status, parseInt(duration) || 0, JSON.stringify(loadedState.history), callSid).run();
      await deleteCallState(env, callSid);
    } else {
      await env.DB.prepare(
        `UPDATE call_logs SET outcome = ?, duration_seconds = ? WHERE call_sid = ?`
      ).bind(status, parseInt(duration) || 0, callSid).run();
    }
  } catch (e) { console.log("Hangup save error:", e.message); }

  try {
    const outboundRow = await env.DB.prepare(
      "SELECT sheet_id, sheet_name, row_number FROM outbound_calls WHERE call_sid = ?"
    ).bind(callSid).first();

    if (outboundRow) {
      const statusText = status === "completed" ? "Completed" : `Failed: ${status}`;
      await sheetsUpdateValue(
        env, outboundRow.sheet_id,
        `${outboundRow.sheet_name}!D${outboundRow.row_number}`,
        statusText
      );
    }
  } catch (e) { console.log("outbound sheet status update error:", e.message); }

  return new Response("ok");
}

// TEMPORARY DIAGNOSTIC — remove once SMS delivery is confirmed working
async function handleDebugSms(request, env) {
  const apiKey = request.headers.get("X-API-Key");
  if (!env.INTERNAL_API_KEY || apiKey !== env.INTERNAL_API_KEY) {
    return jsonResponse({ error: "Invalid authentication credentials" }, 401);
  }
  const to = new URL(request.url).searchParams.get("to");
  if (!to) return jsonResponse({ error: "?to=+91XXXXXXXXXX required" }, 400);
  try {
    const data = await sendSms(env, to, "Heart of Foodies test SMS - if you got this, SMS sending works.");
    return jsonResponse({ sent: true, data });
  } catch (e) {
    return jsonResponse({ error: e.message }, 500);
  }
}

// TEMPORARY DIAGNOSTIC — remove once sheet access is confirmed
async function handleDebugSheet(request, env) {
  const apiKey = request.headers.get("X-API-Key");
  if (!env.INTERNAL_API_KEY || apiKey !== env.INTERNAL_API_KEY) {
    return jsonResponse({ error: "Invalid authentication credentials" }, 401);
  }
  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  const range = url.searchParams.get("range") || "Sheet1!A1:E10";
  if (!id) return jsonResponse({ error: "?id=<spreadsheetId> required" }, 400);
  try {
    const rows = await sheetsGetValues(env, id, range);
    return jsonResponse({ ok: true, rows });
  } catch (e) {
    return jsonResponse({ error: e.message }, 500);
  }
}

// ════════════════════════════════════════════════════════════════════════════
// LLM TURN LOOP (OpenAI function-calling)
// ════════════════════════════════════════════════════════════════════════════

async function callOpenAIWithTools(env, messages) {
  const resp = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      messages,
      tools: TOOLS,
      tool_choice: "auto",
      max_tokens: 500,
      temperature: 0.3,
    }),
  });

  if (!resp.ok) {
    const err = await resp.text();
    throw new Error(`OpenAI API error ${resp.status}: ${err}`);
  }

  const data = await resp.json();
  return data.choices?.[0]?.message;
}

async function runAgentTurn(env, history, workerUrl, ctx) {
  const messages = [...history];

  for (let i = 0; i < 6; i++) {
    const message = await callOpenAIWithTools(env, messages);

    if (message.tool_calls?.length) {
      messages.push({
        role: "assistant",
        content: message.content || null,
        tool_calls: message.tool_calls,
      });

      // Dedupe identical (name + args) calls the model sometimes repeats in one batch —
      // execute once, reuse the result for every matching tool_call_id. Independent calls
      // (e.g. duplicate search_menu lookups) run in parallel instead of piling up
      // sequential network round-trips; finalize_order/confirm_payment_received handle
      // their own internal step ordering, so no cross-call ordering is needed here.
      const resultCache = new Map();
      function runCall(call) {
        const argsRaw = call.function.arguments || "{}";
        const cacheKey = `${call.function.name}:${argsRaw}`;
        if (resultCache.has(cacheKey)) return resultCache.get(cacheKey);

        const promise = (async () => {
          try {
            const args = JSON.parse(argsRaw);
            return await executeTool(env, call.function.name, args, workerUrl, ctx);
          } catch (e) {
            console.log("Tool execution error:", call.function.name, e.message);
            return { error: e.message };
          }
        })();
        resultCache.set(cacheKey, promise);
        return promise;
      }

      const results = await Promise.all(message.tool_calls.map((call) => runCall(call)));
      message.tool_calls.forEach((call, idx) => {
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(results[idx]) });
      });
      continue;
    }

    messages.push({ role: "assistant", content: message.content || "" });
    return { reply: message.content || "", messages };
  }

  return { reply: AI_ERROR, messages };
}

// Drops older assistant(tool_calls)+tool-response groups once the conversation has more than
// keepRecentToolGroups of them, keeping only the most recent ones plus all plain user/assistant
// turns intact. Prevents the resent input-token count (and per-turn latency) from growing
// unbounded over a long call, without losing the natural-language thread of the conversation.
function trimHistory(history, keepRecentToolGroups = 4) {
  const groupStarts = [];
  for (let i = 0; i < history.length; i++) {
    if (history[i].role === "assistant" && history[i].tool_calls?.length) groupStarts.push(i);
  }
  if (groupStarts.length <= keepRecentToolGroups) return history;

  const cutoff = groupStarts[groupStarts.length - keepRecentToolGroups];
  const result = [];
  let i = 0;
  while (i < history.length) {
    const msg = history[i];
    if (msg.role === "assistant" && msg.tool_calls?.length && i < cutoff) {
      const toolCallIds = new Set(msg.tool_calls.map((c) => c.id));
      i++;
      while (i < history.length && history[i].role === "tool" && toolCallIds.has(history[i].tool_call_id)) i++;
      continue;
    }
    result.push(msg);
    i++;
  }
  return result;
}

// ════════════════════════════════════════════════════════════════════════════
// TOOL EXECUTION
// ════════════════════════════════════════════════════════════════════════════

function buildInvoicePdfUrl(orderId, totalGbp, itemsSummary) {
  return `https://invoice-pdf.rpachange369.workers.dev/invoice?orderId=${encodeURIComponent(orderId)}&total=${totalGbp}&items=${encodeURIComponent(itemsSummary)}`;
}

function printInvoiceInBackground(env, ctx, orderId, totalGbp, itemsSummary) {
  if (!itemsSummary) return;
  const printPromise = printNodeSubmit(env, {
    printerId: Number(env.DEFAULT_PRINTER_ID) || 75303492,
    contentType: "pdf_uri",
    content: buildInvoicePdfUrl(orderId, totalGbp, itemsSummary),
  }).catch((e) => console.log("Print error:", e.message));
  if (ctx) ctx.waitUntil(printPromise);
}

async function executeTool(env, name, args, workerUrl, ctx) {
  switch (name) {
    case "search_menu":
      return await searchMenu(env, args.query);

    case "finalize_order": {
      const {
        OrderId, Type, Name, Phone, TotalGbp, ItemsSummary,
        Address, ReservationDateTime, Guests, PaymentsStatus, WantsPaymentLink,
      } = args;

      const sheetType     = Type === "table_booking" ? "Booking" : "Order";
      const orderMode     = Type === "delivery" ? "Delivery" : Type === "takeaway" ? "Takeaway" : "";
      const preOrderItems = Type === "table_booking" ? (ItemsSummary || "") : "";
      const orderItems    = Type === "table_booking" ? "" : (ItemsSummary || "");
      const sheetId   = env.OPS_SHEET_ID || env.MENU_SHEET_ID;
      const sheetName = env.OPS_SHEET_NAME || "Operations";

      const dbPromise = env.DB.prepare(`
        INSERT INTO orders (order_id, type, name, phone, total_gbp, payments_status, source, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'call', datetime('now'))
        ON CONFLICT(order_id) DO UPDATE SET
          type = excluded.type, name = excluded.name, phone = excluded.phone,
          total_gbp = excluded.total_gbp, payments_status = excluded.payments_status,
          updated_at = datetime('now')
      `).bind(OrderId, Type, Name, Phone, TotalGbp, PaymentsStatus).run();

      const sheetPromise = sheetsAppendRow(env, sheetId, `${sheetName}!A:K`, [
        sheetType, Name, Phone, ReservationDateTime || "", Guests || "",
        preOrderItems, orderMode, orderItems, Address || "", "", "",
      ]);

      const stripePromise = WantsPaymentLink
        ? createStripeCheckoutLink(env, { OrderId, TotalGbp, Description: `Heart of Foodies order ${OrderId}` }, workerUrl)
        : Promise.resolve(null);

      await Promise.all([dbPromise, sheetPromise, stripePromise]);

      let smsBody;
      if (Type === "delivery") {
        const stripeLink = WantsPaymentLink ? await getStripeLink(env, OrderId) : null;
        smsBody = `Heart of Foodies - Order ${OrderId}\n${orderItems}\nTotal: GBP ${TotalGbp}\nPay here: ${stripeLink?.payment_url || "(payment link unavailable, please call the restaurant)"}`;
      } else if (Type === "takeaway") {
        const stripeLink = WantsPaymentLink ? await getStripeLink(env, OrderId) : null;
        const paymentLine = stripeLink?.payment_url ? `\nPay here: ${stripeLink.payment_url}` : `\nPay on pickup.`;
        smsBody = `Heart of Foodies - Takeaway Order ${OrderId}\n${orderItems}\nTotal: GBP ${TotalGbp}${paymentLine}`;
      } else {
        const preOrderLine = preOrderItems ? `\nPreorder: ${preOrderItems}` : "";
        smsBody = `Heart of Foodies - Booking ${OrderId}\nDate/time: ${ReservationDateTime}\nGuests: ${Guests}${preOrderLine}\nSee you soon!`;
      }

      let smsSent = true, smsError = null;
      try {
        await sendSms(env, Phone, smsBody);
      } catch (e) {
        smsSent = false;
        smsError = e.message;
        console.log("finalize_order SMS error:", e.message);
      }

      if (Type !== "table_booking") {
        printInvoiceInBackground(env, ctx, OrderId, TotalGbp, orderItems);
      }

      return { finalized: true, smsSent, smsError };
    }

    case "confirm_payment_received": {
      const { OrderId, Phone, TotalGbp, ItemsSummary } = args;

      let smsSent = true, smsError = null;
      try {
        await sendSms(env, Phone, `Heart of Foodies - Order ${OrderId} confirmed! Payment of GBP ${TotalGbp} received. Your food is on its way.`);
      } catch (e) {
        smsSent = false;
        smsError = e.message;
        console.log("confirm_payment_received SMS error:", e.message);
      }

      await env.DB.prepare(
        `UPDATE orders SET payments_status = 'Paid', updated_at = datetime('now') WHERE order_id = ?`
      ).bind(OrderId).run();

      printInvoiceInBackground(env, ctx, OrderId, TotalGbp, ItemsSummary);

      return { confirmed: true, smsSent, smsError };
    }

    case "print_test_invoice":
      return await printNodeSubmit(env, {
        printerId: Number(env.DEFAULT_PRINTER_ID) || 75303492,
        contentType: "pdf_uri",
        content: "https://invoice-pdf.rpachange369.workers.dev/invoice?orderId=DUMMY-001&total=24.50&items=2x%20Burger%20-%20GBP%2010.00%0A1x%20Fries%20-%20GBP%204.50",
      });

    case "ops_check_payments_status":
      return await checkStripePaymentStatus(env, args.OrderId);

    default:
      return { error: `Unknown tool ${name}` };
  }
}

// ── Stripe ────────────────────────────────────────────────────────────────────
async function createStripeCheckoutLink(env, { OrderId, TotalGbp, Description }, workerUrl) {
  const amountPence = Math.round(Number(TotalGbp) * 100);

  const body = new URLSearchParams();
  body.set("mode", "payment");
  body.set("line_items[0][price_data][currency]", "gbp");
  body.set("line_items[0][price_data][unit_amount]", String(amountPence));
  body.set("line_items[0][price_data][product_data][name]", Description || `Heart of Foodies order ${OrderId}`);
  body.set("line_items[0][quantity]", "1");
  body.set("success_url", `${workerUrl}/order-success`);
  body.set("cancel_url", `${workerUrl}/order-cancelled`);
  body.set("metadata[order_id]", OrderId);

  const resp = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(`Stripe error: ${data.error?.message || JSON.stringify(data)}`);

  await saveStripeLink(env, OrderId, data.id, data.url);
  return { created: true };
}

async function checkStripePaymentStatus(env, orderId) {
  const stripeLink = await getStripeLink(env, orderId);
  const sessionId = stripeLink?.session_id;
  if (!sessionId) return { status: "Unpaid" };

  const resp = await fetch(`https://api.stripe.com/v1/checkout/sessions/${sessionId}`, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(`Stripe error: ${JSON.stringify(data)}`);

  return { status: data.payment_status === "paid" ? "Paid" : "Unpaid" };
}

// ── Twilio SMS ────────────────────────────────────────────────────────────────
async function sendSms(env, to, body) {
  const auth = btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`);
  const form = new URLSearchParams();
  form.set("To", to);
  form.set("From", env.TWILIO_PHONE_NUMBER);
  form.set("Body", body);

  const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: "POST",
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(`Twilio SMS error: ${JSON.stringify(data)}`);
  return data;
}

// ── PrintNode ─────────────────────────────────────────────────────────────────
async function printNodeSubmit(env, { printerId, contentType, content }) {
  const auth = btoa(`${env.PRINTNODE_API_KEY}:`);
  const resp = await fetch("https://api.printnode.com/printjobs", {
    method: "POST",
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      printerId: Number(printerId) || Number(env.DEFAULT_PRINTER_ID) || 75303492,
      title: "Heart of Foodies Invoice",
      contentType,
      content,
      source: "Heart of Foodies Voice Agent",
    }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(`PrintNode error: ${JSON.stringify(data)}`);
  return { printed: true, jobId: data };
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function twiml(body) {
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`,
    { headers: { "Content-Type": "text/xml" } }
  );
}

function escXml(str) {
  return (str || "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

// Forces short standalone digit runs (phone-number tails, confirmation codes) to be read out
// one digit at a time via SSML, instead of Twilio's TTS reading them as a whole number.
// Longer runs (dates, order IDs) don't match \b\d{3,4}\b so are left to read naturally.
function sayDigitsClearly(escapedText) {
  return escapedText.replace(/\b\d{3,4}\b/g, (match) => {
    // Skip likely years (19xx/20xx) so dates read naturally instead of digit-by-digit.
    if (match.length === 4 && /^(19|20)\d{2}$/.test(match)) return match;
    return `<say-as interpret-as="characters">${match}</say-as>`;
  });
}

function todayYYYYMMDD() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get("year")}${get("month")}${get("day")}`;
}

function nowUKTime() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get("hour")}:${get("minute")}`;
}

function todayHumanReadable() {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", weekday: "long", day: "numeric", month: "long", year: "numeric",
  }).format(new Date());
}

function buildSystemContent(callerPhone) {
  let content = `${SYSTEM_PROMPT}\n\nToday's date is ${todayYYYYMMDD()} (format YYYYMMDD, UK time) — that is, ${todayHumanReadable()}. Use the YYYYMMDD value whenever you generate an OrderId — do not guess or use any other date.\n\nThe current time is ${nowUKTime()} (24-hour, UK time). When taking a table booking, if the requested date is today (${todayHumanReadable()}), the requested time MUST be after ${nowUKTime()} — if the customer asks for a time today that has already passed, tell them that time has already gone and ask them to choose a later time today or a different date. Also reject any booking date that is before today.`;

  if (callerPhone) {
    const last4Spoken = callerPhone.slice(-4).split("").join(" ");
    content += `\n\nThe customer's phone number has already been detected from Caller ID as ${callerPhone} (E.164 format). Skip the "Phone (UK mobile)" collection steps entirely — do NOT ask the customer to speak or repeat their phone number. Just confirm it once naturally, e.g. "I have your number ending in ${last4Spoken}, is that right?" (say each digit separately, not as a whole number), then use ${callerPhone} directly wherever Phone is needed (OrderId generation, finalize_order, confirm_payment_received). Only ask for a different number if the customer says this one is wrong or they explicitly want to use a different number.`;
  }

  return content;
}

function textResponse(text) {
  return new Response(text, { headers: { "Content-Type": "text/plain" } });
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

async function saveCallState(env, callSid, state) {
  try {
    await env.DB.prepare(`
      INSERT INTO call_state (call_sid, history, updated_at) VALUES (?, ?, datetime('now'))
      ON CONFLICT(call_sid) DO UPDATE SET history = excluded.history, updated_at = datetime('now')
    `).bind(callSid, JSON.stringify(state.history)).run();
  } catch (e) { console.log("call_state save error:", e.message); }
}

async function getCallState(env, callSid) {
  try {
    const row = await env.DB.prepare("SELECT history FROM call_state WHERE call_sid = ?").bind(callSid).first();
    return row ? { history: JSON.parse(row.history) } : null;
  } catch (e) {
    console.log("call_state load error:", e.message);
    return null;
  }
}

async function deleteCallState(env, callSid) {
  try {
    await env.DB.prepare("DELETE FROM call_state WHERE call_sid = ?").bind(callSid).run();
  } catch (e) { console.log("call_state delete error:", e.message); }
}

async function saveStripeLink(env, orderId, sessionId, paymentUrl) {
  await env.DB.prepare(`
    INSERT INTO stripe_links (order_id, session_id, payment_url) VALUES (?, ?, ?)
    ON CONFLICT(order_id) DO UPDATE SET session_id = excluded.session_id, payment_url = excluded.payment_url
  `).bind(orderId, sessionId, paymentUrl).run();
}

async function getStripeLink(env, orderId) {
  return await env.DB.prepare(
    "SELECT session_id, payment_url FROM stripe_links WHERE order_id = ?"
  ).bind(orderId).first();
}
