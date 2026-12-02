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

  db.groups[jid].warns ??= {};

  return db.groups[jid];
}

/* ----------------------------- HELPERS ---------------------------- */

// Link: http/https, www., invite WhatsApp, wa.me, t.me
// oppure qualsiasi dominio che finisce con .com / .net / .org ecc.
const LINK_REGEX = new RegExp(
  "(https?:\\/\\/|www\\.|chat\\.whatsapp\\.com\\/|wa\\.me\\/|t\\.me\\/|" +
  "\\b[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:com|net|org|it|io|me|xyz|gg|ly|co|tv|info|link|click)\\b)",
  "i"
);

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

function getContent(msg) {
  return (
    baileys.normalizeMessageContent?.(msg.message) ??
    msg.message ??
    {}
  );
}

function getText(msg) {
  const content = getContent(msg);

  return (
    content.conversation ??
    content.extendedTextMessage?.text ??
    content.imageMessage?.caption ??
    content.videoMessage?.caption ??
    ""
  );
}

function getContextInfo(msg) {
  const content = getContent(msg);

  return Object.values(content).find(
    value => value && typeof value === "object" && value.contextInfo
  )?.contextInfo;
}

function mentioned(msg) {
  return getContextInfo(msg)?.mentionedJid ?? [];
}

function getQuoted(msg) {
  const ctx = getContextInfo(msg);

  if (!ctx?.stanzaId) return null;

  return {
    id: ctx.stanzaId,
    participant: ctx.participant,
    message: ctx.quotedMessage
  };
}

async function downloadBuffer(mediaMessage, kind) {
  const stream = await baileys.downloadContentFromMessage(
    mediaMessage,
    kind
  );

  const chunks = [];

  for await (const chunk of stream) {
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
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

function participantIds(participant) {
  return collectJids([
    participant?.id,
    participant?.jid,
    participant?.lid,
    participant?.phoneNumber
  ]);
}

function findParticipant(metadata, identities) {
  if (!metadata?.participants) return undefined;

  return metadata.participants.find(participant =>
    sameIdentitySet(participantIds(participant), identities)
  );
}

function botIdentities(currentSock) {
  return collectJids([
    currentSock.user?.id,
    currentSock.user?.lid,
    currentSock.user?.phoneNumber,
    currentSock.user?.jid
  ]);
}

function findBotParticipant(metadata, currentSock) {
  return findParticipant(metadata, botIdentities(currentSock));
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

function updateOk(result) {
  return Array.isArray(result) &&
    result.length > 0 &&
    result.every(item =>
      Number(item?.status) >= 200 &&
      Number(item?.status) < 300
    );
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

/* ------------------------------- MENU ----------------------------- */

function buildMenu() {
  const p = config.prefix;

  return `╭━━━━━━━━━━━━━━━━━━━╮
   🤖 *${config.botName}* V1.0
╰━━━━━━━━━━━━━━━━━━━╯

┏━━ 🛡️ *MODERAZIONE* ━━┓
┃ ${p}kick @utente
┃ ${p}warn @utente
┃ ${p}unwarn @utente
┃ ${p}warns @utente
┃ ${p}delete (rispondi al messaggio)
┃ ${p}promote @utente
┃ ${p}demote @utente
┗━━━━━━━━━━━━━━━━━━━┛

┏━━ ⚙️ *GRUPPO* ━━━━━┓
┃ ${p}antilink on|off
┃ ${p}welcome on|off
┃ ${p}open / ${p}close
┃ ${p}link
┃ ${p}groupinfo
┃ ${p}admins
┗━━━━━━━━━━━━━━━━━━━┛

┏━━ 📣 *TAG* ━━━━━━━┓
┃ ${p}tagall [testo]
┃ ${p}hidetag [testo]
┗━━━━━━━━━━━━━━━━━━━┛

┏━━ 🧰 *UTILITÀ* ━━━━┓
┃ ${p}ping
┃ ${p}alive
┃ ${p}vv (rispondi a un 1 view)
┃ ${p}menu / ${p}help
┗━━━━━━━━━━━━━━━━━━━┛

_Comandi di moderazione riservati agli admin._
_Il bot deve essere admin per kick, delete e link._`;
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
              const jid = typeof user === "string"
                ? user
                : user?.id ?? user?.jid;

              if (!jid) continue;

              await currentSock.sendMessage(event.id, {
                text: `👋 Benvenuto/a @${jidNumber(jid)} nel gruppo!\nLeggi le regole e divertiti.`,
                mentions: [jid]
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

          /* ------------------------- ANTI-LINK ------------------------ */

          if (
            isGroup(chat) &&
            text &&
            groupSettings(chat).antilink &&
            LINK_REGEX.test(text)
          ) {
            try {
              // Admin e owner possono mandare link
              if (!(await canModerate()) && await botIsAdmin()) {
                await currentSock.sendMessage(chat, {
                  delete: msg.key
                });

                const author = msg.key.participant;

                await currentSock.sendMessage(chat, {
                  text: `🔗 @${jidNumber(author)}, i link non sono consentiti qui.\nMessaggio eliminato.`,
                  mentions: author ? [author] : []
                });

                continue;
              }
            } catch (error) {
              console.error("Anti-link:", error.message);
            }
          }

          if (!text.startsWith(config.prefix)) continue;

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

          // Controlli comuni: gruppo / admin / bot admin
          async function guard({ mod = false, bot = false } = {}) {
            if (!isGroup(chat)) {
              await reply("⚠️ Questo comando funziona solo nei gruppi.");
              return false;
            }

            if (mod && !(await canModerate())) {
              await reply("🚫 Solo gli amministratori possono usarlo.");
              return false;
            }

            if (bot && !(await botIsAdmin())) {
              await reply(
                "⚠️ Devo essere amministratore del gruppo per farlo."
              );
              return false;
            }

            return true;
          }

          // Utente bersaglio: menzione oppure risposta a un messaggio
          async function getTarget(usage) {
            const quoted = getQuoted(msg);
            const target = mentioned(msg)[0] ?? quoted?.participant;

            if (!target) {
              await reply(`ℹ️ Uso: ${usage}\nMenziona l'utente o rispondi a un suo messaggio.`);
              return null;
            }

            const metadata = await getMetadata();
            const participant = findParticipant(metadata, target);

            if (!participant) {
              await reply("❌ Utente non trovato nel gruppo.");
              return null;
            }

            return participant;
          }

          async function isProtected(participant) {
            const metadata = await getMetadata();
            const bot = findBotParticipant(metadata, currentSock);
            const ids = participantIds(participant);

            return (
              isAdminParticipant(participant) ||
              isOwner(ids) ||
              sameIdentitySet(ids, botIdentities(currentSock)) ||
              (bot && sameIdentitySet(ids, participantIds(bot)))
            );
          }

          async function participantsUpdate(ids, action) {
            try {
              const result = await currentSock.groupParticipantsUpdate(
                chat,
                ids,
                action
              );

              if (!updateOk(result)) {
                console.error("PARTICIPANTS UPDATE RESULT:", result);
                return false;
              }

              return true;
            } catch (error) {
              console.error("PARTICIPANTS UPDATE ERROR:", error);
              return false;
            }
          }

          try {
            switch (command) {
              case "menu":
              case "help":
                await reply(buildMenu());
                break;

              case "ping": {
                const elapsed =
                  (performance.now() - receivedAt).toFixed(3);

                await reply(`🏓 PONG ${elapsed}ms ⚡️`);
                break;
              }

              case "alive":
                await reply(`✅ ${config.botName} è online.`);
                break;

              case "groupinfo": {
                if (!(await guard())) break;

                const metadata = await getMetadata();
                const admins = metadata.participants
                  .filter(isAdminParticipant).length;

                await reply(
`╭━━ 📋 *INFO GRUPPO* ━━╮
┃ 👥 Nome: ${metadata.subject}
┃ 🙋 Membri: ${metadata.participants.length}
┃ 👑 Admin: ${admins}
┃ 🔗 Anti-link: ${settings.antilink ? "ON" : "OFF"}
┃ 👋 Welcome: ${settings.welcome ? "ON" : "OFF"}
╰━━━━━━━━━━━━━━━━━━━╯`
                );
                break;
              }

              case "admins": {
                if (!(await guard())) break;

                const metadata = await getMetadata();
                const admins = metadata.participants
                  .filter(isAdminParticipant);

                const list = admins
                  .map(a => `👑 @${jidNumber(a.id)}`)
                  .join("\n");

                await currentSock.sendMessage(chat, {
                  text: `*Amministratori del gruppo*\n\n${list}`,
                  mentions: admins.map(a => a.id)
                }, { quoted: msg });

                break;
              }

              case "tagall": {
                if (!(await guard({ mod: true }))) break;

                const metadata = await getMetadata();
                const members = metadata.participants
                  .map(participant => participant.id)
                  .filter(Boolean);

                const body = args.join(" ") || "Attenzione a tutti!";
                const list = members
                  .map(jid => `┃ @${jidNumber(jid)}`)
                  .join("\n");

                await currentSock.sendMessage(chat, {
                  text: `📣 *${body}*\n\n╭━━━━━━━━━━━━╮\n${list}\n╰━━━━━━━━━━━━╯`,
                  mentions: members
                });

                break;
              }

              case "hidetag": {
                if (!(await guard({ mod: true }))) break;

                const metadata = await getMetadata();
                const members = metadata.participants
                  .map(participant => participant.id)
                  .filter(Boolean);

                await currentSock.sendMessage(chat, {
                  text: args.join(" ") || "📣",
                  mentions: members
                });

                break;
              }

              case "antilink": {
                if (!(await guard({ mod: true }))) break;

                const value = args[0]?.toLowerCase();

                if (!["on", "off"].includes(value)) {
                  await reply(`ℹ️ Uso: ${config.prefix}antilink on oppure off`);
                  break;
                }

                settings.antilink = value === "on";
                saveDB();

                await reply(
                  settings.antilink
                    ? "🔗 Anti-link *ATTIVO*. I link dei non-admin verranno eliminati."
                    : "🔓 Anti-link *DISATTIVATO*."
                );
                break;
              }

              case "welcome": {
                if (!(await guard({ mod: true }))) break;

                const value = args[0]?.toLowerCase();

                if (!["on", "off"].includes(value)) {
                  await reply(`ℹ️ Uso: ${config.prefix}welcome on oppure off`);
                  break;
                }

                settings.welcome = value === "on";
                saveDB();

                await reply(
                  settings.welcome
                    ? "👋 Messaggio di benvenuto *ATTIVO*."
                    : "🔕 Messaggio di benvenuto *DISATTIVATO*."
                );
                break;
              }

              case "kick":
              case "ban": {
                if (!(await guard({ mod: true, bot: true }))) break;

                const target = await getTarget(`${config.prefix}kick @utente`);
                if (!target) break;

                if (await isProtected(target)) {
                  await reply(
                    "🛡️ Non posso rimuovere un amministratore, il proprietario o me stesso."
                  );
                  break;
                }

                const removed = await participantsUpdate([target.id], "remove");

                if (!removed) {
                  await reply(
                    "❌ WhatsApp non ha confermato la rimozione. Controlla i permessi del bot."
                  );
                  break;
                }

                await currentSock.sendMessage(chat, {
                  text: `🚪 @${jidNumber(target.id)} è stato rimosso dal gruppo.`,
                  mentions: [target.id]
                });

                break;
              }

              case "delete":
              case "del": {
                if (!(await guard({ mod: true }))) break;

                const quoted = getQuoted(msg);

                if (!quoted) {
                  await reply(
                    `ℹ️ Rispondi al messaggio da eliminare con ${config.prefix}delete`
                  );
                  break;
                }

                const fromBot =
                  !quoted.participant ||
                  sameIdentitySet(quoted.participant, botIdentities(currentSock));

                if (!fromBot && !(await botIsAdmin())) {
                  await reply(
                    "⚠️ Devo essere amministratore per eliminare i messaggi degli altri."
                  );
                  break;
                }

                try {
                  await currentSock.sendMessage(chat, {
                    delete: {
                      remoteJid: chat,
                      fromMe: fromBot,
                      id: quoted.id,
                      participant: quoted.participant
                    }
                  });

                  // elimina anche il comando per tenere pulita la chat
                  if (await botIsAdmin()) {
                    await currentSock.sendMessage(chat, {
                      delete: msg.key
                    });
                  }
                } catch (error) {
                  console.error("DELETE ERROR:", error);
                  await reply("❌ Non sono riuscito a eliminare il messaggio.");
                }

                break;
              }

              case "warn": {
                if (!(await guard({ mod: true }))) break;

                const target = await getTarget(`${config.prefix}warn @utente`);
                if (!target) break;

                if (await isProtected(target)) {
                  await reply("🛡️ Non posso avvertire questo utente.");
                  break;
                }

                const key = normalizeJid(target.id);

                settings.warns[key] = (settings.warns[key] || 0) + 1;

                const count = settings.warns[key];
                const limit = config.warnLimit;

                saveDB();

                await currentSock.sendMessage(chat, {
                  text: `⚠️ Avvertimento *${count}/${limit}* per @${jidNumber(target.id)}.`,
                  mentions: [target.id]
                });

                if (count >= limit) {
                  if (!(await botIsAdmin())) {
                    await reply(
                      "⚠️ Limite raggiunto, ma non sono admin e non posso rimuoverlo."
                    );
                    break;
                  }

                  const removed = await participantsUpdate([target.id], "remove");

                  if (removed) {
                    delete settings.warns[key];
                    saveDB();

                    await currentSock.sendMessage(chat, {
                      text: `🚪 @${jidNumber(target.id)} rimosso per aver raggiunto il limite di avvertimenti.`,
                      mentions: [target.id]
                    });
                  } else {
                    await reply("❌ Non sono riuscito a rimuovere l'utente.");
                  }
                }

                break;
              }

              case "unwarn": {
                if (!(await guard({ mod: true }))) break;

                const target = await getTarget(`${config.prefix}unwarn @utente`);
                if (!target) break;

                const key = normalizeJid(target.id);

                if (!settings.warns[key]) {
                  await reply("✅ Questo utente non ha avvertimenti.");
                  break;
                }

                settings.warns[key] -= 1;

                if (settings.warns[key] <= 0) delete settings.warns[key];

                saveDB();

                await currentSock.sendMessage(chat, {
                  text: `✅ Avvertimento rimosso a @${jidNumber(target.id)}. Ora: *${settings.warns[key] || 0}/${config.warnLimit}*.`,
                  mentions: [target.id]
                });

                break;
              }

              case "warns": {
                if (!(await guard())) break;

                const target = await getTarget(`${config.prefix}warns @utente`);
                if (!target) break;

                const count = settings.warns[normalizeJid(target.id)] || 0;

                await currentSock.sendMessage(chat, {
                  text: `📊 @${jidNumber(target.id)} ha *${count}/${config.warnLimit}* avvertimenti.`,
                  mentions: [target.id]
                }, { quoted: msg });

                break;
              }

              case "promote": {
                if (!(await guard({ mod: true, bot: true }))) break;

                const target = await getTarget(`${config.prefix}promote @utente`);
                if (!target) break;

                if (isAdminParticipant(target)) {
                  await reply("👑 Questo utente è già amministratore.");
                  break;
                }

                if (!(await participantsUpdate([target.id], "promote"))) {
                  await reply("❌ Non sono riuscito a promuovere l'utente.");
                  break;
                }

                await currentSock.sendMessage(chat, {
                  text: `👑 @${jidNumber(target.id)} è ora amministratore.`,
                  mentions: [target.id]
                });

                break;
              }

              case "demote": {
                if (!(await guard({ mod: true, bot: true }))) break;

                const target = await getTarget(`${config.prefix}demote @utente`);
                if (!target) break;

                if (!isAdminParticipant(target)) {
                  await reply("ℹ️ Questo utente non è amministratore.");
                  break;
                }

                if (await isProtected({ ...target, admin: null, isAdmin: false, superadmin: false })) {
                  await reply("🛡️ Non posso retrocedere il proprietario o me stesso.");
                  break;
                }

                if (!(await participantsUpdate([target.id], "demote"))) {
                  await reply("❌ Non sono riuscito a retrocedere l'utente.");
                  break;
                }

                await currentSock.sendMessage(chat, {
                  text: `⬇️ @${jidNumber(target.id)} non è più amministratore.`,
                  mentions: [target.id]
                });

                break;
              }

              case "open":
              case "close": {
                if (!(await guard({ mod: true, bot: true }))) break;

                try {
                  await currentSock.groupSettingUpdate(
                    chat,
                    command === "close" ? "announcement" : "not_announcement"
                  );

                  await reply(
                    command === "close"
                      ? "🔒 Gruppo *chiuso*: possono scrivere solo gli admin."
                      : "🔓 Gruppo *aperto*: tutti possono scrivere."
                  );
                } catch (error) {
                  console.error("GROUP SETTING ERROR:", error);
                  await reply("❌ Non sono riuscito a cambiare le impostazioni.");
                }

                break;
              }

              case "link": {
                if (!(await guard({ mod: true, bot: true }))) break;

                try {
                  const code = await currentSock.groupInviteCode(chat);
                  await reply(`🔗 Link del gruppo:\nhttps://chat.whatsapp.com/${code}`);
                } catch (error) {
                  console.error("INVITE CODE ERROR:", error);
                  await reply("❌ Non sono riuscito a ottenere il link.");
                }

                break;
              }

              case "vv": {
                if (!(await canModerate())) {
                  await reply("🚫 Solo gli amministratori possono usarlo.");
                  break;
                }

                const quoted = getQuoted(msg);

                const inner = quoted?.message
                  ? baileys.normalizeMessageContent?.(quoted.message) ??
                    quoted.message
                  : null;

                const media =
                  inner?.imageMessage ??
                  inner?.videoMessage ??
                  inner?.audioMessage;

                if (!media) {
                  await reply(
                    `ℹ️ Rispondi a una foto/video "1 visualizzazione" con ${config.prefix}vv`
                  );
                  break;
                }

                const kind = inner.imageMessage
                  ? "image"
                  : inner.videoMessage
                    ? "video"
                    : "audio";

                try {
                  const buffer = await downloadBuffer(media, kind);
                  const ownerJid = `${config.ownerNumber}@s.whatsapp.net`;
                  const caption = media.caption || "";

                  if (kind === "image") {
                    await currentSock.sendMessage(ownerJid, {
                      image: buffer,
                      caption
                    });
                  } else if (kind === "video") {
                    await currentSock.sendMessage(ownerJid, {
                      video: buffer,
                      caption,
                      mimetype: media.mimetype
                    });
                  } else {
                    await currentSock.sendMessage(ownerJid, {
                      audio: buffer,
                      mimetype: media.mimetype || "audio/ogg; codecs=opus",
                      ptt: Boolean(media.ptt)
                    });
                  }

                  // conferma discreta: solo una reazione, nessun messaggio
                  await currentSock.sendMessage(chat, {
                    react: { text: "✅", key: msg.key }
                  });
                } catch (error) {
                  console.error("VV ERROR:", error);
                  await reply(
                    "❌ Non sono riuscito a recuperare il contenuto (potrebbe essere già scaduto o non più scaricabile)."
                  );
                }

                break;
              }

              default:
                await reply(
                  `❓ Comando non riconosciuto. Usa ${config.prefix}menu`
                );
            }
          } catch (error) {
            console.error("COMMAND ERROR:", error);
            await reply("⚠️ Si è verificato un errore durante il comando.");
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
