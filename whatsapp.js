const graphVersion = process.env.GRAPH_API_VERSION || "v27.0";

export async function sendTextMessage(to, body) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;

  if (!token || !phoneNumberId) {
    throw new Error("Configurazione Cloud API incompleta.");
  }

  const response = await fetch(
    `https://graph.facebook.com/${graphVersion}/${phoneNumberId}/messages`,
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
        text: { preview_url: false, body }
      })
    }
  );

  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    // Non stampare token o intestazioni di autenticazione nei log.
    throw new Error(`Meta Cloud API ha risposto HTTP ${response.status}: ${
      result?.error?.message || "errore non dettagliato"
    }`);
  }
  return result;
}

export function commandReply(text) {
  const command = text.trim().toLowerCase().split(/\s+/)[0];

  if (command === ".ping") return "Pong! DRAIN BOT è online.";
  if (command === ".alive") return "DRAIN BOT è attivo.";
  if (command === ".help") return "Comandi disponibili: .ping, .alive, .help";
  return null;
}
