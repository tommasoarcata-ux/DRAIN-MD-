import * as baileys from "@whiskeysockets/baileys";
import pino from "pino";
import fs from "node:fs";
import path from "node:path";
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
  throw new Error("Impossibile trovare makeWASocket nella versione installata di Baileys.");
}

fs.mkdirSync(config.dataDir, { recursive: true });

const AUTH_DIR = path.join(config.dataDir, "session");
const DB_FILE = path.join(config.dataDir, "database.json");

function loadDB() {
  if (!fs.existsSync(DB_FILE)) return { groups: {} };

  try {
    const parsed = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("il contenuto non è un oggetto JSON");
    }
    parsed.groups ??= {};
    return parsed;
  } catch (error) {
    throw new Error(`Database non leggibile (${DB_FILE}): ${error.message}`);
  }
}

const db = loadDB();
const pendingKick = new Map();
let reconnectTimer;
let starting = false;

function saveDB() {
  const temporaryFile = `${DB_FILE}.tmp`;
  fs.writeFileSync(temporaryFile, JSON.stringify(db, null, 2), { mode: 0o600 });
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

function jidNumber(jid = "") {
  return jid.split("@")[0].split(":")[0];
}

function isOwner(jid) {
  return Boolean(config.ownerNumber) &&
    jidNumber(jid) === config.ownerNumber;
}

function getText(msg) {
  const content = baileys.normalizeMessageContent?.(msg.message) ?? msg.message ?? {};
  return content.conversation
    ?? content.extendedTextMessage?.text
    ?? content.imageMessage?.caption
    ?? content.videoMessage?.caption
    ?? "";
}

function mentioned(msg) {
  const content = baileys.normalizeMessageContent?.(msg.message) ?? msg.message ?? {};
  return content.extendedTextMessage?.contextInfo?.mentionedJid ?? [];
}

function isGroup(jid) {
  return jid?.endsWith("@g.us");
}

function isAdminParticipant(participant) {
  return Boolean(participant?.admin || participant?.superadmin);
}

function findParticipant(metadata, jid) {
  return metadata.participants.find(participant => participant.id === jid) ??
    metadata.participants.find(participant => jidNumber(participant.id) === jidNumber(jid));
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    start().catch(error => {
      console.error("Riconnessione fallita:", error.message);
      scheduleReconnect();
    });
  }, 3000);
}

async function start() {
  if (starting) return;
  starting = true;

  try {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: process.env.LOG_LEVEL || "silent" }),
      markOnlineOnConnect: false
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", ({ connection, lastDisconnect }) => {
      if (connection === "open") {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
        console.log("DRAIN BOT collegato.");
      }

      if (connection === "close") {
        const code = lastDisconnect?.error?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          console.error("Sessione disconnessa da WhatsApp. Elimina la sessione solo se vuoi collegare di nuovo il dispositivo.");
          return;
        }
        console.log("Connessione chiusa. Riconnessione tra 3 secondi...");
        scheduleReconnect();
      }
    });

    // Il codice viene generato solo in esecuzione e non viene salvato nel repository.
    if (!state.creds.registered) {
      if (!config.ownerNumber) {
        throw new Error("Imposta OWNER_NUMBER con il numero internazionale (solo cifre) prima del primo avvio.");
      }

      try {
        await new Promise(resolve => setTimeout(resolve, 3000));
        const pairingCode = await sock.requestPairingCode(config.ownerNumber);
        console.log("CODICE DI COLLEGAMENTO (non condividerlo):", pairingCode);
        console.log("Inserisci il codice in WhatsApp > Dispositivi collegati.");
      } catch (error) {
        console.error("Errore codice di collegamento:", error.message);
      }
    }

    sock.ev.on("group-participants.update", async event => {
      try {
        const settings = groupSettings(event.id);
        if (event.action === "add" && settings.welcome) {
          for (const user of event.participants) {
            await sock.sendMessage(event.id, {
              text: `Benvenuto/a @${jidNumber(user)}!`,
              mentions: [user]
            });
          }
        }
        saveDB();
      } catch (error) {
        console.error("Errore aggiornamento gruppo:", error.message);
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;

      for (const msg of messages) {
        if (!msg.message || msg.key.fromMe) continue;

        const chat = msg.key.remoteJid;
        if (!chat) continue;

        const sender = msg.key.participant ?? msg.key.remoteJid;
        const text = getText(msg).trim();

        if (!text.startsWith(config.prefix)) {
          if (
            isGroup(chat) &&
            groupSettings(chat).antilink &&
            /(https?:\/\/|www\.|chat\.whatsapp\.com\/)/i.test(text)
          ) {
            try {
              const metadata = await sock.groupMetadata(chat);
              const bot = findParticipant(metadata, sock.user.id);
              const senderMetadata = findParticipant(metadata, sender);

              if (isAdminParticipant(bot) && !isAdminParticipant(senderMetadata)) {
                await sock.sendMessage(chat, { delete: msg.key });
                await sock.sendMessage(chat, { text: "Link non consentito: messaggio rimosso." });
              }
            } catch (error) {
              console.error("Anti-link:", error.message);
            }
          }
          continue;
        }

        const [rawCommand, ...args] = text.slice(config.prefix.length).split(/\s+/);
        // Un messaggio composto dal solo prefisso non deve causare un errore
        // non gestito nel listener asincrono.
        if (!rawCommand) continue;

        const command = rawCommand.toLowerCase();
        const settings = isGroup(chat) ? groupSettings(chat) : null;
        const reply = body => sock.sendMessage(chat, { text: body }, { quoted: msg });

        const isAdmin = async () => {
          if (!isGroup(chat)) return false;
          const metadata = await sock.groupMetadata(chat);
          return isAdminParticipant(findParticipant(metadata, sender));
        };

        const botIsAdmin = async () => {
          const metadata = await sock.groupMetadata(chat);
          return isAdminParticipant(findParticipant(metadata, sock.user.id));
        };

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
Il bot deve essere amministratore per eliminare messaggi o membri.`
              );
              break;

            case "ping":
              await reply("Pong! DRAIN BOT è attivo.");
              break;

            case "alive":
              await reply(`${config.botName} è online.`);
              break;

            case "groupinfo": {
              if (!isGroup(chat)) return reply("Usa questo comando in un gruppo.");
              const metadata = await sock.groupMetadata(chat);
              await reply(`Nome: ${metadata.subject}\nMembri: ${metadata.participants.length}\nID: ${chat}`);
              break;
            }

            case "tagall":
            case "hidetag": {
              if (!isGroup(chat)) return reply("Solo nei gruppi.");
              if (!(await isAdmin()) && !isOwner(sender)) return reply("Solo amministratori.");
              const metadata = await sock.groupMetadata(chat);
              const mentions = metadata.participants.map(participant => participant.id);
              const body = args.join(" ") || "Attenzione a tutti!";
              await sock.sendMessage(chat, { text: body, mentions });
              break;
            }

            case "antilink": {
              if (!isGroup(chat)) return reply("Solo nei gruppi.");
              if (!(await isAdmin()) && !isOwner(sender)) return reply("Solo amministratori.");
              const value = args[0]?.toLowerCase();
              if (!["on", "off"].includes(value)) {
                return reply("Uso: .antilink on oppure .antilink off");
              }
              settings.antilink = value === "on";
              saveDB();
              await reply(`Anti-link ${value.toUpperCase()}.`);
              break;
            }

            case "welcome": {
              if (!isGroup(chat)) return reply("Solo nei gruppi.");
              if (!(await isAdmin()) && !isOwner(sender)) return reply("Solo amministratori.");
              const value = args[0]?.toLowerCase();
              if (!["on", "off"].includes(value)) {
                return reply("Uso: .welcome on oppure .welcome off");
              }
              settings.welcome = value === "on";
              saveDB();
              await reply(`Welcome ${value.toUpperCase()}.`);
              break;
            }

            case "warn": {
              if (!isGroup(chat)) return reply("Solo nei gruppi.");
              if (!(await isAdmin()) && !isOwner(sender)) return reply("Solo amministratori.");
              const target = mentioned(msg)[0];
              if (!target) return reply("Menziona una persona: .warn @utente");
              settings.warns[target] = (settings.warns[target] || 0) + 1;
              saveDB();
              await sock.sendMessage(chat, {
                text: `Avvertimento ${settings.warns[target]}/${config.warnLimit} per @${jidNumber(target)}.`,
                mentions: [target]
              });
              break;
            }

            case "kick": {
              if (!isGroup(chat)) return reply("Solo nei gruppi.");
              if (!(await isAdmin()) && !isOwner(sender)) return reply("Solo amministratori.");
              const target = mentioned(msg)[0];
              if (!target) return reply("Uso: .kick @utente");
              if (!(await botIsAdmin())) return reply("Devo essere amministratore del gruppo.");

              const metadata = await sock.groupMetadata(chat);
              const targetMetadata = findParticipant(metadata, target);
              if (!targetMetadata) return reply("Utente non trovato nel gruppo.");
              if (isAdminParticipant(targetMetadata)) return reply("Non posso rimuovere un amministratore.");

              pendingKick.set(chat, {
                target: targetMetadata.id,
                requester: sender,
                expires: Date.now() + 30000
              });
              await reply(`Confermi la rimozione di @${jidNumber(target)}? Rispondi con .confermakick entro 30 secondi.`);
              break;
            }

            case "confermakick": {
              const pending = pendingKick.get(chat);
              if (!pending || pending.requester !== sender || pending.expires < Date.now()) {
                pendingKick.delete(chat);
                return reply("Nessuna rimozione in attesa o conferma scaduta.");
              }
              if (!(await isAdmin()) && !isOwner(sender)) return reply("Solo amministratori.");
              if (!(await botIsAdmin())) return reply("Devo essere amministratore del gruppo.");

              const metadata = await sock.groupMetadata(chat);
              const targetMetadata = findParticipant(metadata, pending.target);
              if (!targetMetadata || isAdminParticipant(targetMetadata)) {
                pendingKick.delete(chat);
                return reply("L'utente non è più rimovibile (assente o ora amministratore).");
              }

              await sock.groupParticipantsUpdate(chat, [targetMetadata.id], "remove");
              pendingKick.delete(chat);
              await reply("Rimozione eseguita.");
              break;
            }

            default:
              break;
          }
        } catch (error) {
          console.error("Errore comando:", error.message);
          await reply("Si è verificato un errore. Controlla i permessi del bot.");
        }
      }
    });
  } finally {
    starting = false;
  }
}

start().catch(error => {
  console.error("Avvio fallito:", error);
  process.exitCode = 1;
});
