import * as baileys from "@whiskeysockets/baileys";
import pino from "pino";
import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import { config } from "./config.js";

const makeWASocket =
  baileys.default?.default ??
  baileys.default ??
  baileys.makeWASocket;

const {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = baileys;

if (typeof makeWASocket !== "function") {
  throw new Error("Impossibile trovare makeWASocket.");
}

fs.mkdirSync(config.dataDir, { recursive: true });

const AUTH_DIR = path.join(config.dataDir, "session");
const DB_FILE = path.join(config.dataDir, "database.json");

function loadDB() {
  if (!fs.existsSync(DB_FILE)) return { groups: {} };

  try {
    const parsed = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Database non valido.");
    }

    parsed.groups ??= {};
    return parsed;
  } catch (error) {
    throw new Error(`Database non leggibile: ${error.message}`);
  }
}

const db = loadDB();
const pendingKick = new Map();

let reconnectTimer;
let reconnectAttempts = 0;
let starting = false;
let pairingCodeRequested = false;
let loggedOut = false;
let sock;

function saveDB() {
  const temporaryFile = `${DB_FILE}.tmp`;

  fs.writeFileSync(
    temporaryFile,
    JSON.stringify(db, null, 2),
    { mode: 0o600 }
  );

  fs.renameSync(temporaryFile, DB_FILE);
}

function groupSettings(jid) {
  db.groups[jid] ??= {
    antilink: false,
    welcome: false,
    warns: {}
  };

  return db.groups[jid];
}

/* ----------------------------- HELPERS ---------------------------- */

function jidNumber(jid = "") {
  return String(jid).split("@")[0].split(":")[0];
}

function normalizeJid(jid) {
  if (typeof jid !== "string" || !jid) return null;

  if (!jid.includes("@")) {
    jid = `${jid.split(":")[0]}@s.whatsapp.net`;
  }

  try {
    return baileys.jidNormalizedUser
      ? baileys.jidNormalizedUser(jid)
      : jid;
  } catch {
    return jid;
  }
}

function collectJids(value) {
  const values = Array.isArray(value) ? value.flat(Infinity) : [value];

  return [...new Set(
    values
      .filter(value => typeof value === "string" && value)
      .map(normalizeJid)
      .filter(Boolean)
  )];
}

function sameJid(a, b) {
  const jidA = normalizeJid(a);
  const jidB = normalizeJid(b);

  return Boolean(jidA && jidB && jidA === jidB);
}

function sameIdentitySet(a, b) {
  const first = collectJids(a);
  const second = collectJids(b);

  return first.some(jid => second.includes(jid));
}

function isOwner(jid) {
  if (!config.ownerNumber) return false;

  const ownerJid = `${config.ownerNumber}@s.whatsapp.net`;

  return sameIdentitySet(jid, ownerJid);
}

function getText(msg) {
  const content =
    baileys.normalizeMessageContent?.(msg.message) ??
    msg.message ??
    {};

  return (
    content.conversation ??
    content.extendedTextMessage?.text ??
    content.imageMessage?.caption ??
    content.videoMessage?.caption ??
    ""
  );
}

function mentioned(msg) {
  const content =
    baileys.normalizeMessageContent?.(msg.message) ??
    msg.message ??
    {};

  return content.extendedTextMessage?.contextInfo?.mentionedJid ?? [];
}

function isGroup(jid) {
  return jid?.endsWith("@g.us");
}

function isAdminParticipant(participant) {
  return Boolean(
    participant?.admin === "admin" ||
    participant?.admin === "superadmin" ||
    participant?.isAdmin ||
    participant?.superadmin
  );
}

function findParticipant(metadata, identities) {
  if (!metadata?.participants) return undefined;

  return metadata.participants.find(participant => {
    const participantIds = collectJids([
      participant.id,
      participant.jid,
      participant.lid,
      participant.phoneNumber
    ]);

    return sameIdentitySet(participantIds, identities);
  });
}

function findBotParticipant(metadata, currentSock) {
  const botIds = collectJids([
    currentSock.user?.id,
    currentSock.user?.lid,
    currentSock.user?.phoneNumber,
    currentSock.user?.jid
  ]);

  return findParticipant(metadata, botIds);
}

function getMessageSender(msg, chat) {
  if (!isGroup(chat)) {
    return collectJids(msg.key.remoteJid);
  }

  return collectJids([
    msg.key.participant,
    msg.key.participantAlt
  ]);
}

function scheduleReconnect() {
  if (reconnectTimer || loggedOut) return;

  const delay = Math.min(
    1000 * (2 ** reconnectAttempts),
    60000
  );

  reconnectAttempts++;

  console.log(
    `Riconnessione WhatsApp tra ${Math.round(delay / 1000)} secondi.`
  );

  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;

    start().catch(error => {
      console.error("Riconnessione fallita:", error.message);
      scheduleReconnect();
    });
  }, delay);
}

/* ------------------------------- START ---------------------------- */

async function start() {
  if (starting || loggedOut) return;

  starting = true;

  try {
    const { state, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    if (!state.creds.registered && pairingCodeRequested) {
      console.error("Sessione non registrata. Controllare il collegamento.");
      return;
    }

    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      version,
      auth: state,
      logger: pino({
        level: process.env.LOG_LEVEL || "silent"
      }),
      markOnlineOnConnect: false
    });

    const currentSock = sock;

    currentSock.ev.on("creds.update", saveCreds);

    currentSock.ev.on(
      "connection.update",
      ({ connection, lastDisconnect }) => {
        if (connection === "open") {
          reconnectAttempts = 0;

          if (reconnectTimer) {
            clearTimeout(reconnectTimer);
          }

          reconnectTimer = undefined;
          console.log("DRAIN BOT collegato.");
        }

        if (connection === "close") {
          const code = lastDisconnect?.error?.output?.statusCode;

          if (code === DisconnectReason.loggedOut) {
            loggedOut = true;
            console.error("Sessione disconnessa da WhatsApp.");
            return;
          }

          if (code === DisconnectReason.connectionReplaced) {
            loggedOut = true;
            console.error("Connessione sostituita da un'altra sessione.");
            return;
          }

          if (!state.creds.registered) {
            pairingCodeRequested = false;
            console.log("Pairing non completato. Reset per nuovo codice.");
          }

          scheduleReconnect();
        }
      }
    );

    if (!state.creds.registered && !pairingCodeRequested) {
      if (!config.ownerNumber) {
        throw new Error(
          "Imposta OWNER_NUMBER con il numero internazionale, solo cifre."
        );
      }

      pairingCodeRequested = true;

      try {
        await new Promise(resolve => setTimeout(resolve, 3000));

        const pairingCode =
          await currentSock.requestPairingCode(config.ownerNumber);

        console.log("====================================================");
        console.log("👉 CODICE DI COLLEGAMENTO (NON CONDIVIDERE):", pairingCode);
        console.log("👉 Inseriscilo in WhatsApp > Dispositivi collegati.");
        console.log("====================================================");
      } catch (error) {
        pairingCodeRequested = false;
        console.error("Errore codice di collegamento:", error.message);
      }
    }

    currentSock.ev.on(
      "group-participants.update",
      async event => {
        try {
          const settings = groupSettings(event.id);

          if (event.action === "add" && settings.welcome) {
            for (const user of event.participants) {
              await currentSock.sendMessage(event.id, {
                text: `Benvenuto/a @${jidNumber(user)}!`,
                mentions: [user]
              });
            }
          }

          saveDB();
        } catch (error) {
          console.error("Errore aggiornamento gruppo:", error.message);
        }
      }
    );

    currentSock.ev.on(
      "messages.upsert",
      async ({ messages, type }) => {
        if (type !== "notify") return;

        for (const msg of messages) {
          if (!msg.message || msg.key.fromMe) continue;

          const receivedAt = performance.now();
          const chat = msg.key.remoteJid;

          if (!chat) continue;

          const sender = getMessageSender(msg, chat);
          const text = getText(msg).trim();

          if (!text.startsWith(config.prefix)) {
            if (
              isGroup(chat) &&
              groupSettings(chat).antilink &&
              /(https?:\/\/|www\.|chat\.whatsapp\.com\/)/i.test(text)
            ) {
              try {
                const metadata = await currentSock.groupMetadata(chat);

                const bot = findBotParticipant(metadata, currentSock);
                const senderMetadata = findParticipant(metadata, sender);

                if (
                  isAdminParticipant(bot) &&
                  !isAdminParticipant(senderMetadata)
                ) {
                  await currentSock.sendMessage(chat, {
                    delete: msg.key
                  });

                  await currentSock.sendMessage(chat, {
                    text: "Link non consentito: messaggio rimosso."
                  });
                }
              } catch (error) {
                console.error("Anti-link:", error.message);
              }
            }

            continue;
          }

          const [rawCommand, ...args] =
            text.slice(config.prefix.length).split(/\s+/);

          if (!rawCommand) continue;

          const command = rawCommand.toLowerCase();

          const settings = isGroup(chat)
            ? groupSettings(chat)
            : null;

          const reply = body =>
            currentSock.sendMessage(
              chat,
              { text: body },
              { quoted: msg }
            );

          let metadataPromise;

          async function getMetadata() {
            if (!isGroup(chat)) return null;

            metadataPromise ??= currentSock.groupMetadata(chat);
            return metadataPromise;
          }

          async function isAdmin() {
            const metadata = await getMetadata();
            if (!metadata) return false;

            return isAdminParticipant(
              findParticipant(metadata, sender)
            );
          }

          async function botIsAdmin() {
            const metadata = await getMetadata();
            if (!metadata) return false;

            const bot = findBotParticipant(metadata, currentSock);

            console.log("BOT ADMIN CHECK:", {
              found: Boolean(bot),
              admin: bot?.admin ?? false,
              superadmin: bot?.superadmin ?? false
            });

            return isAdminParticipant(bot);
          }

          async function canModerate() {
            return isOwner(sender) || await isAdmin();
          }

          try {
            switch (command) {
              case "menu":
              case "help":
                await reply(
`${config.botName} V1.0

.menu / .help
.ping
.alive
.groupinfo
.tagall
.hidetag
.antilink on|off
.welcome on|off
.warn @utente
.kick @utente
.confermakick

Comandi di moderazione riservati agli amministratori.
Il bot deve essere amministratore per rimuovere messaggi o membri.`
                );
                break;

              case "ping": {
                const elapsed =
                  (performance.now() - receivedAt).toFixed(3);

                await reply(`.PONG ${elapsed}ms ⚡️`);
                break;
              }

              case "alive":
                await reply(`${config.botName} è online.`);
                break;

              case "groupinfo": {
                if (!isGroup(chat)) {
                  await reply("Usa questo comando in un gruppo.");
                  break;
                }

                const metadata = await getMetadata();

                await reply(
                  `Nome: ${metadata.subject}\nMembri: ${metadata.participants.length}`
                );
                break;
              }

              case "tagall":
              case "hidetag": {
                if (!isGroup(chat)) {
                  await reply("Solo nei gruppi.");
                  break;
                }

                if (!(await canModerate())) {
                  await reply("Solo amministratori.");
                  break;
                }

                const metadata = await getMetadata();
                const mentions = metadata.participants
                  .map(participant => participant.id)
                  .filter(Boolean);

                const body =
                  args.join(" ") || "Attenzione a tutti!";

                await currentSock.sendMessage(chat, {
                  text: body,
                  mentions
                });

                break;
              }

              case "antilink": {
                if (!isGroup(chat)) {
                  await reply("Solo nei gruppi.");
                  break;
                }

                if (!(await canModerate())) {
                  await reply("Solo amministratori.");
                  break;
                }

                const value = args[0]?.toLowerCase();

                if (!["on", "off"].includes(value)) {
                  await reply("Uso: .antilink on oppure .antilink off");
                  break;
                }

                settings.antilink = value === "on";
                saveDB();

                await reply(`Anti-link ${value.toUpperCase()}.`);
                break;
              }

              case "welcome": {
                if (!isGroup(chat)) {
                  await reply("Solo nei gruppi.");
                  break;
                }

                if (!(await canModerate())) {
                  await reply("Solo amministratori.");
                  break;
                }

                const value = args[0]?.toLowerCase();

                if (!["on", "off"].includes(value)) {
                  await reply("Uso: .welcome on oppure .welcome off");
                  break;
                }

                settings.welcome = value === "on";
                saveDB();

                await reply(`Welcome ${value.toUpperCase()}.`);
                break;
              }

              case "warn": {
                if (!isGroup(chat)) {
                  await reply("Solo nei gruppi.");
                  break;
                }

                if (!(await canModerate())) {
                  await reply("Solo amministratori.");
                  break;
                }

                const target = mentioned(msg)[0];

                if (!target) {
                  await reply("Menziona una persona: .warn @utente");
                  break;
                }

                settings.warns[target] =
                  (settings.warns[target] || 0) + 1;

                saveDB();

                await currentSock.sendMessage(chat, {
                  text:
                    `Avvertimento ${settings.warns[target]}/${config.warnLimit} per @${jidNumber(target)}.`,
                  mentions: [target]
                });

                break;
              }

              case "kick": {
                if (!isGroup(chat)) {
                  await reply("Solo nei gruppi.");
                  break;
                }

                if (!(await canModerate())) {
                  await reply("Solo amministratori.");
                  break;
                }

                const target = mentioned(msg)[0];

                if (!target) {
                  await reply("Uso: .kick @utente");
                  break;
                }

                const metadata = await getMetadata();

                const bot = findBotParticipant(metadata, currentSock);

                if (!isAdminParticipant(bot)) {
                  await reply(
                    "Il bot non risulta amministratore. Controlla i suoi permessi nel gruppo."
                  );
                  break;
                }

                const targetMetadata =
                  findParticipant(metadata, target);

                if (!targetMetadata) {
                  await reply("Utente non trovato nel gruppo.");
                  break;
                }

                if (isAdminParticipant(targetMetadata)) {
                  await reply("Non posso rimuovere un amministratore.");
                  break;
                }

                pendingKick.set(chat, {
                  target: targetMetadata.id,
                  requester: sender,
                  expires: Date.now() + 30000
                });

                await reply(
                  "Confermi la rimozione dell'utente? Rispondi con .confermakick entro 30 secondi."
                );

                break;
              }

              case "confermakick": {
                if (!isGroup(chat)) {
                  await reply("Solo nei gruppi.");
                  break;
                }

                if (!(await canModerate())) {
                  await reply("Solo amministratori.");
                  break;
                }

                const pending = pendingKick.get(chat);

                if (!pending || pending.expires < Date.now()) {
                  pendingKick.delete(chat);
                  await reply("Nessuna rimozione in attesa.");
                  break;
                }

                if (!sameIdentitySet(pending.requester, sender)) {
                  await reply(
                    "Solo chi ha richiesto il kick può confermarlo."
                  );
                  break;
                }

                const metadata = await getMetadata();
                const bot = findBotParticipant(metadata, currentSock);

                if (!isAdminParticipant(bot)) {
                  await reply("Il bot non risulta amministratore.");
                  break;
                }

                const targetMetadata =
                  findParticipant(metadata, pending.target);

                if (!targetMetadata) {
                  pendingKick.delete(chat);
                  await reply("L'utente non è più presente nel gruppo.");
                  break;
                }

                if (isAdminParticipant(targetMetadata)) {
                  pendingKick.delete(chat);
                  await reply("Non posso rimuovere un amministratore.");
                  break;
                }

                try {
                  const result =
                    await currentSock.groupParticipantsUpdate(
                      chat,
                      [targetMetadata.id],
                      "remove"
                    );

                  const successful = Array.isArray(result) &&
                    result.length > 0 &&
                    result.every(item =>
                      Number(item?.status) >= 200 &&
                      Number(item?.status) < 300
                    );

                  if (!successful) {
                    console.error("KICK RESULT:", result);
                    await reply(
                      "WhatsApp non ha confermato la rimozione. Controlla i permessi del bot."
                    );
                    break;
                  }

                  pendingKick.delete(chat);
                  await reply("Utente rimosso dal gruppo.");
                } catch (error) {
                  console.error("KICK ERROR:", error);
                  await reply("Non sono riuscito a rimuovere l'utente.");
                }

                break;
              }

              default:
                await reply("Comando non riconosciuto. Usa .menu");
            }
          } catch (error) {
            console.error("COMMAND ERROR:", error);
            await reply("Si è verificato un errore durante il comando.");
          }
        }
      }
    );
  } catch (error) {
    console.error("Avvio WhatsApp fallito:", error);
    scheduleReconnect();
  } finally {
    starting = false;
  }
}

/* --------------------------- SERVER HTTP -------------------------- */

const server = createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, {
      "Content-Type": "application/json"
    });

    res.end(JSON.stringify({
      status: "ok",
      bot: config.botName
    }));

    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/plain"
  });

  res.end("DRAIN BOT online");
});

server.listen(process.env.PORT || 10000, "0.0.0.0", () => {
  console.log("Health server avviato.");
});

process.on("SIGTERM", () => {
  console.log("Arresto richiesto.");

  try {
    sock?.end?.(new Error("SIGTERM"));
  } catch {}

  server.close(() => process.exit(0));
});

start();
