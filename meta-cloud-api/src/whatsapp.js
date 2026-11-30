import { createHmac, timingSafeEqual } from "node:crypto";

const API_VERSION = process.env.GRAPH_API_VERSION || "v27.0";

export function verifyWebhook(token) {
  return Boolean(
    process.env.META_VERIFY_TOKEN &&
    token === process.env.META_VERIFY_TOKEN
  );
}

function verifySignature(body, signature) {
  const secret = process.env.META_APP_SECRET;

  if (!secret || !signature) return false;

  const expected =
    "sha256=" +
    createHmac("sha256", secret).update(body).digest("hex");

  const a = Buffer.from(expected);
  const b = Buffer.from(signature);

  return a.length === b.length && timingSafeEqual(a, b);
}

async function sendMessage(to, text) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;

  if (!token || !phoneId) {
    throw new Error("Configurazione WhatsApp incompleta.");
  }

  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${phoneId}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "text",
        text: { body: text }
      })
    }
  );

  if (!response.ok) {
    throw new Error(`WhatsApp API: ${response.status}`);
  }
}

export async function handleWebhook(rawBody, signature) {
  if (!verifySignature(rawBody, signature)) {
    throw new Error("Firma webhook non valida.");
  }

  const data = JSON.parse(rawBody);

  for (const entry of data.entry || []) {
    for (const change of entry.changes || []) {
      const messages = change.value?.messages || [];

      for (const message of messages) {
        if (message.type !== "text") continue;

        const command = message.text?.body?.trim().toLowerCase();
        let reply;

        if (command === ".ping") {
          reply = "Pong! DRAIN BOT è attivo.";
        } else if (command === ".alive") {
          reply = "DRAIN BOT è online.";
        } else if (command === ".help") {
          reply = "Comandi disponibili: .ping, .alive, .help";
        }

        if (reply) {
          await sendMessage(message.from, reply);
        }
      }
    }
  }
}
