
import * as baileys from "@whiskeysockets/baileys";
import pino from "pino";
import fs from "node:fs";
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

const DB_FILE = "./database.json";
const db = fs.existsSync(DB_FILE)
  ? JSON.parse(fs.readFileSync(DB_FILE, "utf8"))
  : { groups: {} };

const pendingKick = new Map();

function saveDB() {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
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
  return jidNumber(jid) === String(config.ownerNumber).replace(/\D/g, "");
}

function getText(msg) {
  const m = msg.message ?? {};
  return m.conversation
    ?? m.extendedTextMessage?.text
    ?? m.imageMessage?.caption
    ?? m.videoMessage?.caption
    ?? "";
}

function mentioned(msg) {
  return msg.message?.extendedTextMessage?.contextInfo?.mentionedJid ?? [];
}

function isGroup(jid) {
  return jid?.endsWith("@g.us");
}

async function start() {
  const { state, saveCreds } =
    await useMultiFileAuthState("./session");

  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    markOnlineOnConnect: false
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", ({ connection, lastDisconnect }) => {
    if (connection === "open") {
      console.log("DRAIN BOT collegato.");
    }

    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;

      if (code !== DisconnectReason.loggedOut) {
        console.log("Connessione chiusa. Riconnessione...");
        setTimeout(start, 3000);
      } else {
        console.log("Sessione disconnessa. Serve un nuovo collegamento.");
      }
    }
  });

  // Collegamento tramite codice WhatsApp a 8 cifre
  if (!state.creds.registered) {
    const number = String(config.ownerNumber).replace(/\D/g, "");

    if (!number) {
      throw new Error("Inserisci ownerNumber in config.js");
    }

    try {
      await new Promise(resolve => setTimeout(resolve, 3000));
      const pairingCode = await sock.requestPairingCode(number);
      console.log("CODICE DI COLLEGAMENTO:", pairingCode);
      console.log("Inserisci il codice su WhatsApp > Dispositivi collegati.");
    } catch (err) {
      console.error("Errore codice di collegamento:", err.message);
    }
  }

  sock.ev.on("group-participants.update", async (ev) => {
    const settings = groupSettings(ev.id);

    if (ev.action === "add" && settings.welcome) {
      for (const user of ev.participants) {
        await sock.sendMessage(ev.id, {
          text: `Benvenuto/a @${jidNumber(user)}!`,
          mentions: [user]
        });
      }
    }

    saveDB();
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
            const meta = await sock.groupMetadata(chat);
            const bot = meta.participants.find(p => p.id === sock.user.id);
            const senderMeta = meta.participants.find(p => p.id === sender);

            if (bot?.admin && !senderMeta?.admin) {
              await sock.sendMessage(chat, { delete: msg.key });
              await sock.sendMessage(chat, {
                text: "Link non consentito: messaggio rimosso."
              });
            }
          } catch (e) {
            console.log("Anti-link:", e.message);
          }
        }
        continue;
      }

      const [rawCommand, ...args] =
        text.slice(config.prefix.length).split(/\s+/);

      const command = rawCommand.toLowerCase();
      const settings = isGroup(chat) ? groupSettings(chat) : null;

      const reply = body =>
        sock.sendMessage(chat, { text: body }, { quoted: msg });

      const isAdmin = async () => {
        if (!isGroup(chat)) return false;
        const meta = await sock.groupMetadata(chat);
        const actor = meta.participants.find(p => p.id === sender);
        return Boolean(actor?.admin || actor?.superadmin);
      };

      const botIsAdmin = async () => {
        const meta = await sock.groupMetadata(chat);
        const bot = meta.participants.find(p => p.id === sock.user.id);
        return Boolean(bot?.admin || bot?.superadmin);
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
            if (!isGroup(chat))
              return reply("Usa questo comando in un gruppo.");

            const meta = await sock.groupMetadata(chat);

            await reply(
              `Nome: ${meta.subject}\nMembri: ${meta.participants.length}\nID: ${chat}`
            );
            break;
          }

          case "tagall":
          case "hidetag": {
            if (!isGroup(chat)) return reply("Solo nei gruppi.");

            if (!(await isAdmin()) && !isOwner(sender))
              return reply("Solo amministratori.");

            const meta = await sock.groupMetadata(chat);
            const mentions = meta.participants.map(p => p.id);
            const body = args.join(" ") || "Attenzione a tutti!";

            await sock.sendMessage(chat, { text: body, mentions });
            break;
          }

          case "antilink": {
            if (!isGroup(chat)) return reply("Solo nei gruppi.");

            if (!(await isAdmin()) && !isOwner(sender))
              return reply("Solo amministratori.");

            const value = args[0]?.toLowerCase();

            if (!["on", "off"].includes(value))
              return reply("Uso: .antilink on oppure .antilink off");

            settings.antilink = value === "on";
            saveDB();

            await reply(`Anti-link ${value.toUpperCase()}.`);
            break;
          }

          case "welcome": {
            if (!isGroup(chat)) return reply("Solo nei gruppi.");

            if (!(await isAdmin()) && !isOwner(sender))
              return reply("Solo amministratori.");

            const value = args[0]?.toLowerCase();

            if (!["on", "off"].includes(value))
              return reply("Uso: .welcome on oppure .welcome off");

            settings.welcome = value === "on";
            saveDB();

            await reply(`Welcome ${value.toUpperCase()}.`);
            break;
          }

          case "warn": {
            if (!isGroup(chat)) return reply("Solo nei gruppi.");

            if (!(await isAdmin()) && !isOwner(sender))
              return reply("Solo amministratori.");

            const target = mentioned(msg)[0];

            if (!target)
              return reply("Menziona una persona: .warn @utente");

            settings.warns[target] =
              (settings.warns[target] || 0) + 1;

            saveDB();

            await sock.sendMessage(chat, {
              text: `Avvertimento ${settings.warns[target]}/${config.warnLimit} per @${jidNumber(target)}.`,
              mentions: [target]
            });
            break;
          }

          case "kick": {
            if (!isGroup(chat)) return reply("Solo nei gruppi.");

            if (!(await isAdmin()) && !isOwner(sender))
              return reply("Solo amministratori.");

            const target = mentioned(msg)[0];

            if (!target)
              return reply("Uso: .kick @utente");

            if (!(await botIsAdmin()))
              return reply("Devo essere amministratore del gruppo.");

            const meta = await sock.groupMetadata(chat);
            const targetMeta = meta.participants.find(p => p.id === target);

            if (!targetMeta)
              return reply("Utente non trovato nel gruppo.");

            if (targetMeta.admin || targetMeta.superadmin)
              return reply("Non posso rimuovere un amministratore.");

            pendingKick.set(chat, {
              target,
              requester: sender,
              expires: Date.now() + 30000
            });

            await reply(
              `Confermi la rimozione di @${jidNumber(target)}? Rispondi con .confermakick entro 30 secondi.`
            );
            break;
          }

          case "confermakick": {
            const pending = pendingKick.get(chat);

            if (
              !pending ||
              pending.requester !== sender ||
              pending.expires < Date.now()
            ) {
              return reply("Nessuna rimozione in attesa o conferma scaduta.");
            }

            if (!(await isAdmin()) && !isOwner(sender))
              return reply("Solo amministratori.");

            if (!(await botIsAdmin()))
              return reply("Devo essere amministratore del gruppo.");

            await sock.groupParticipantsUpdate(
              chat,
              [pending.target],
              "remove"
            );

            pendingKick.delete(chat);
            await reply("Rimozione eseguita.");
            break;
          }

          default:
            break;
        }
      } catch (err) {
        console.log("Errore comando:", err.message);
        await reply("Si è verificato un errore. Controlla i permessi del bot.");
      }
    }
  });
}

start().catch(err => console.error("Avvio fallito:", err));
