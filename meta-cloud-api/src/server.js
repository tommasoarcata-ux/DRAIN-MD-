import { createServer } from "node:http";
import {
  verifyWebhook,
  handleWebhook
} from "./whatsapp.js";

const port = Number(process.env.PORT || 3000);

const server = createServer(async (req, res) => {
  if (req.method === "GET" && req.url.startsWith("/webhook")) {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");

    if (mode === "subscribe" && verifyWebhook(token)) {
      res.writeHead(200);
      return res.end(challenge);
    }

    res.writeHead(403);
    return res.end("Verifica non riuscita");
  }

  if (req.method === "POST" && req.url === "/webhook") {
    let body = "";
    for await (const chunk of req) body += chunk;

    try {
      await handleWebhook(body, req.headers["x-hub-signature-256"]);
      res.writeHead(200);
      return res.end("EVENT_RECEIVED");
    } catch (error) {
      console.error("Webhook error:", error.message);
      res.writeHead(500);
      return res.end("Errore webhook");
    }
  }

  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ status: "ok" }));
  }

  res.writeHead(404);
  res.end("Not found");
});

server.listen(port, "0.0.0.0", () => {
  console.log(`Server avviato sulla porta ${port}`);
});
