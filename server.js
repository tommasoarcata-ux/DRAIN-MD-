import { createServer } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { commandReply, sendTextMessage } from "./whatsapp.js";

const port = Number.parseInt(process.env.PORT || "3000", 10);
const verifyToken = process.env.META_VERIFY_TOKEN;
const appSecret = process.env.META_APP_SECRET;

function send(res, status, body, type = "text/plain; charset=utf-8") {
  res.writeHead(status, { "content-type": type });
  res.end(body);
}

function validSignature(rawBody, signature) {
  if (!appSecret) return false;
  if (!signature?.startsWith("sha256=")) return false;

  const expected = "sha256=" + createHmac("sha256", appSecret)
    .update(rawBody)
    .digest("hex");

  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error("Payload troppo grande.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");

  if (req.method === "GET" && url.pathname === "/health") {
    return send(res, 200, JSON.stringify({ status: "ok" }), "application/json");
  }

  // Verifica iniziale del webhook Meta.
  if (req.method === "GET" && url.pathname === "/webhook") {
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");

    if (mode === "subscribe" && verifyToken && token === verifyToken && challenge) {
      return send(res, 200, challenge);
    }
    return send(res, 403, "Verifica webhook non riuscita.");
  }

  if (req.method === "POST" && url.pathname === "/webhook") {
    let rawBody;
    try {
      rawBody = await readBody(req);
    } catch {
      return send(res, 413, "Payload non valido.");
    }

    if (!validSignature(rawBody, req.headers["x-hub-signature-256"])) {
      return send(res, 401, "Firma webhook non valida.");
    }

    let payload;
    try {
      payload = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return send(res, 400, "JSON non valido.");
    }

    // Risponde solo ai messaggi di testo individuali in ingresso.
    // Non gestisce gruppi, partecipanti o moderazione di gruppi.
    const entries = Array.isArray(payload.entry) ? payload.entry : [];
    for (const entry of entries) {
      for (const change of (entry.changes || [])) {
        const value = change.value || {};
        for (const message of (value.messages || [])) {
          if (message.from && message.type === "text" && message.text?.body) {
            const reply = commandReply(message.text.body);
            if (reply) {
              try {
                await sendTextMessage(message.from, reply);
              } catch (error) {
                console.error("Invio Cloud API non riuscito:", error.message);
              }
            }
          }
        }
      }
    }

    return send(res, 200, "EVENT_RECEIVED");
  }

  return send(res, 404, "Not found");
});

server.listen(port, "0.0.0.0", () => {
  console.log(`DRAIN BOT Cloud API pronto sulla porta ${port}.`);
});

function shutdown() {
  server.close(() => process.exit(0));
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
