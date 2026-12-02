import * as baileys from "@whiskeysockets/baileys";
import pino from "pino";
import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import sharp from "sharp";
import { config } from "./config.js";

const makeWASocket =
  baileys.default?.default ??
  baileys.default ??
  baileys.makeWASocket;

const {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  normalizeMessageContent,
  jidNormalizedUser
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
    mode: "public",
    warns: {}
  };

  db.groups[jid].mode ??= "public";
  db.groups[jid].warns ??= {};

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
    return jidNormalizedUser ? jidNormalizedUser(jid) : jid;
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
  const content = normalizeMessageContent?.(msg.message) ?? msg.message ?? {};

  return (
    content.conversation ??
    content.extendedTextMessage?.text ??
    content.imageMessage?.caption ??
    content.videoMessage?.caption ??
    ""
  );
}

function mentioned(msg) {
  const content = normalizeMessageContent?.(msg.message) ?? msg.message ?? {};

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

/* --------------------- WELCOME CARD (SVG → PNG) ------------------- */

function escapeXml(value = "") {
  return String(value).replace(/[<>&'"]/g, char => ({
    "<": "&lt;",
    ">": "&gt;",
    "&": "&amp;",
    "'": "&apos;",
    "\"": "&quot;"
  }[char]));
}

/**
 * Genera l'SVG della welcome card.
 * Layout: rettangolo nero arrotondato, avatar circolare a sinistra
 * con bordo monocromatico, a destra handle bianco semibold e
 * "benvenuto/a in \"NomeGruppo\"!" in grigio.
 */
function buildWelcomeSvg({ handle, groupName, avatarDataUrl }) {
  const W = 900;
  const H = 260;
  const PAD = 32;
  const AVATAR_R = 70;
  const AVATAR_CX = PAD + AVATAR_R;
  const AVATAR_CY = H / 2;
  const TEXT_X = AVATAR_CX + AVATAR_R + 32;

  const avatarImage = avatarDataUrl
    ? `<image href="${escapeXml(avatarDataUrl)}"
              x="${AVATAR_CX - AVATAR_R}"
              y="${AVATAR_CY - AVATAR_R}"
              width="${AVATAR_R * 2}"
              height="${AVATAR_R * 2}"
              clip-path="url(#clipAvatar)"
              preserveAspectRatio="xMidYMid slice"/>`
    : "";

  return `
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <clipPath id="clipAvatar">
      <circle cx="${AVATAR_CX}" cy="${AVATAR_CY}" r="${AVATAR_R}"/>
    </clipPath>
  </defs>

  <!-- card: nero profondo, bordo sottile, angoli arrotondati -->
  <rect x="1" y="1" width="${W - 2}" height="${H - 2}"
        rx="28" ry="28"
        fill="#0A0A0A" stroke="#2C2C2E" stroke-width="2"/>

  <!-- avatar background -->
  <circle cx="${AVATAR_CX}" cy="${AVATAR_CY}" r="${AVATAR_R}" fill="#1C1C1E"/>
  ${avatarImage}

  <!-- bordo avatar monocromatico -->
  <circle cx="${AVATAR_CX}" cy="${AVATAR_CY}" r="${AVATAR_R}"
          fill="none" stroke="#3A3A3C" stroke-width="2"/>

  <!-- handle -->
  <text x="${TEXT_X}" y="${AVATAR_CY - 8}"
        font-family="Inter, 'SF Pro Display', 'Segoe UI', Roboto, sans-serif"
        font-size="34" font-weight="600" fill="#FFFFFF">${escapeXml(handle)}</text>

  <!-- benvenuto/a in "Gruppo" -->
  <text x="${TEXT_X}" y="${AVATAR_CY + 38}"
        font-family="Inter, 'SF Pro Display', 'Segoe UI', Roboto, sans-serif"
        font-size="26" font-weight="300" fill="#8E8E93">${escapeXml(`benvenuto/a in "${groupName}"!`)}</text>
</svg>`;
}

async function buildWelcomeCardPng({ handle, groupName, avatarUrl }) {
  // Prova a scaricare la pfp e convertirla in data URL per l'SVG
  let avatarDataUrl = "";

  if (avatarUrl) {
    try {
      const res = await fetch(avatarUrl);
      if (res.ok) {
        const buffer = Buffer.from(await res.arrayBuffer());
        const mime = res.headers.get("content-type") || "image/jpeg";
        avatarDataUrl = `data:${mime};base64,${buffer.toString("base64")}`;
      }
    } catch (error) {
      console.error("WELCOME AVATAR FETCH:", error.message);
    }
  }

  const svg = buildWelcomeSvg({ handle, groupName, avatarDataUrl });

  return sharp(Buffer.from(svg))
    .png()
    .toBuffer();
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

    /* ---------------------- WELCOME (gruppo) --------------------- */
    currentSock.ev.on(
      "group-participants.update",
      async event => {
        try {
          const settings = groupSettings(event.id);

          if (event.action === "add" && settings.welcome) {
            // recupera nome gruppo una sola volta
            let groupName = "";
            try {
              const metadata = await currentSock.groupMetadata(event.id);
              groupName = metadata.subject || "";
            } catch (error) {
              console.error("WELCOME METADATA:", error.message);
            }

            for (const user of event.participants) {
              try {
                const avatarUrl =
                  await currentSock
                    .profilePictureUrl(user, "image")
                    .catch(() => "");

                const handle = `@${jidNumber(user)}`;

                const png = await buildWelcomeCardPng({
                  handle,
                  groupName: groupName || "questo gruppo",
                  avatarUrl
                });

                await currentSock.sendMessage(event.id, {
                  image: png,
                  caption: `Benvenuto/a @${jidNumber(user)}!`,
                  mentions: [user]
                });
              } catch (error) {
                console.error("WELCOME CARD:", error.message);

                // fallback testuale se qualcosa va storto
                await currentSock.sendMessage(event.id, {
                  text: `Benvenuto/a @${jidNumber(user)} in "${groupName || "questo gruppo"}"!`,
                  mentions: [user]
                });
              }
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

            return isAdminParticipant(bot);
          }

          async function canModerate() {
            return isOwner(sender) || await isAdmin();
          }

          // modalità private: solo owner/admin possono usare comandi
          if (isGroup(chat) && settings?.mode === "private") {
            const allowed = isOwner(sender) || await isAdmin();
            if (!allowed) {
              continue;
            }
          }

          try {
            switch (command) {
              case "menu":
              case "help":
                await reply(
`${config.botName} V1.1

.menu / .help
.ping
.alive
.groupinfo
.tagall / .hidetag
.antilink on|off
.welcome on|off
.mode public|private
.warn @utente
.warnlist
.resetwarn @utente | all
.kick @utente
.confermakick
.mute @utente
.unmute
.del  (rispondi al messaggio)
.vv   (rispondi a un view-once)

Comandi di moderazione riservati agli amministratori.
In modalità private, tutti i comandi sono riservati a owner/admin.`
                );
                break;

              case "ping": {
                const elapsed =
                  (performance.now() - receivedAt).toFixed(3);

                await reply(`.PONG ${elapsed}ms`);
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
                  `Nome: ${metadata.subject}\nMembri: ${metadata.participants.length}\nModalità: ${settings.mode}`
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

              case "mode": {
                if (!isGroup(chat)) {
                  await reply("Solo nei gruppi.");
                  break;
                }

                if (!(await canModerate())) {
                  await reply("Solo amministratori.");
                  break;
                }

                const value = args[0]?.toLowerCase();

                if (!["public", "private"].includes(value)) {
                  await reply("Uso: .mode public oppure .mode private");
                  break;
                }

                settings.mode = value;
                saveDB();

                await reply(
                  value === "public"
                    ? "Modalità PUBBLICA: tutti possono usare i comandi."
                    : "Modalità PRIVATA: solo owner e amministratori."
                );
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

              case "warnlist": {
                if (!isGroup(chat)) {
                  await reply("Solo nei gruppi.");
                  break;
                }

                if (!(await canModerate())) {
                  await reply("Solo amministratori.");
                  break;
                }

                const entries = Object.entries(settings.warns || {});

                if (!entries.length) {
                  await reply("Nessun avvertimento registrato.");
                  break;
                }

                const lines = entries
                  .sort((a, b) => b[1] - a[1])
                  .map(([jid, count]) =>
                    `@${jidNumber(jid)} — ${count}/${config.warnLimit}`
                  )
                  .join("\n");

                const mentions = entries.map(([jid]) => jid);

                await currentSock.sendMessage(chat, {
                  text: `Avvertimenti:\n${lines}`,
                  mentions
                });

                break;
              }

              case "resetwarn": {
                if (!isGroup(chat)) {
                  await reply("Solo nei gruppi.");
                  break;
                }

                if (!(await canModerate())) {
                  await reply("Solo amministratori.");
                  break;
                }

                if (args[0]?.toLowerCase() === "all") {
                  settings.warns = {};
                  saveDB();
                  await reply("Tutti gli avvertimenti azzerati.");
                  break;
                }

                const target = mentioned(msg)[0];

                if (!target) {
                  await reply("Uso: .resetwarn @utente oppure .resetwarn all");
                  break;
                }

                delete settings.warns[target];
                saveDB();

                await currentSock.sendMessage(chat, {
                  text: `Avvertimenti azzerati per @${jidNumber(target)}.`,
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

              case "mute": {
                if (!isGroup(chat)) {
                  await reply("Solo nei gruppi.");
                  break;
                }

                if (!(await canModerate())) {
                  await reply("Solo amministratori.");
                  break;
                }

                if (!(await botIsAdmin())) {
                  await reply("Il bot non risulta amministratore.");
                  break;
                }

                const target = mentioned(msg)[0];

                if (!target) {
                  await reply("Uso: .mute @utente");
                  break;
                }

                const metadata = await getMetadata();
                const targetMetadata = findParticipant(metadata, target);

                if (!targetMetadata) {
                  await reply("Utente non trovato nel gruppo.");
                  break;
                }

                if (isAdminParticipant(targetMetadata)) {
                  await reply("Non posso silenziare un amministratore.");
                  break;
                }

                try {
                  await currentSock.groupSettingUpdate(chat, "announcement");

                  await currentSock.sendMessage(chat, {
                    text: `@${jidNumber(targetMetadata.id)} silenziato: gruppo in sola lettura.`,
                    mentions: [targetMetadata.id]
                  });
                } catch (error) {
                  console.error("MUTE ERROR:", error.message);
                  await reply("Non sono riuscito a silenziare il gruppo.");
                }

                break;
              }

              case "unmute": {
                if (!isGroup(chat)) {
                  await reply("Solo nei gruppi.");
                  break;
                }

                if (!(await canModerate())) {
                  await reply("Solo amministratori.");
                  break;
                }

                if (!(await botIsAdmin())) {
                  await reply("Il bot non risulta amministratore.");
                  break;
                }

                try {
                  await currentSock.groupSettingUpdate(chat, "not_announcement");
                  await reply("Gruppo riattivato: tutti possono scrivere.");
                } catch (error) {
                  console.error("UNMUTE ERROR:", error.message);
                  await reply("Non sono riuscito a riattivare il gruppo.");
                }

                break;
              }

              case "del": {
                if (!isGroup(chat)) {
                  await reply("Solo nei gruppi.");
                  break;
                }

                if (!(await canModerate())) {
                  await reply("Solo amministratori.");
                  break;
                }

                if (!(await botIsAdmin())) {
                  await reply("Il bot non risulta amministratore.");
                  break;
                }

                const ctx =
                  normalizeMessageContent?.(msg.message)?.extendedTextMessage
                    ?.contextInfo ??
                  msg.message?.extendedTextMessage?.contextInfo;

                const quotedKey = ctx?.stanzaId;
                const quotedParticipant = ctx?.participant;

                if (!quotedKey) {
                  await reply("Rispondi al messaggio da eliminare con .del");
                  break;
                }

                try {
                  await currentSock.sendMessage(chat, {
                    delete: {
                      remoteJid: chat,
                      fromMe: false,
                      id: quotedKey,
                      participant: quotedParticipant
                    }
                  });
                } catch (error) {
                  console.error("DEL ERROR:", error.message);
                  await reply("Non sono riuscito a eliminare il messaggio.");
                }

                break;
              }

              case "vv": {
                // Rispondi a un view-once con .vv
                const normalized = normalizeMessageContent?.(msg.message) ?? msg.message;

                const ctx =
                  normalized?.extendedTextMessage?.contextInfo ??
                  normalized?.imageMessage?.contextInfo ??
                  normalized?.videoMessage?.contextInfo ??
                  normalized?.audioMessage?.contextInfo;

                const quoted = ctx?.quotedMessage;
                const quotedId = ctx?.stanzaId;
                const quotedParticipant = ctx?.participant;

                if (!quoted || !quotedId) {
                  await reply(
                    "Rispondi a un messaggio 'visualizza una volta' con .vv"
                  );
                  break;
                }

                // Il contenuto può essere annidato in vari wrapper
                const candidates = [
                  quoted.viewOnceMessageV2?.message,
                  quoted.viewOnceMessage?.message,
                  quoted.viewOnceMessageV2Extension?.message,
                  quoted
                ].filter(Boolean);

                let inner = null;
                for (const candidate of candidates) {
                  if (
                    candidate?.imageMessage ||
                    candidate?.videoMessage ||
                    candidate?.audioMessage
                  ) {
                    inner = candidate;
                    break;
                  }
                }

                if (!inner) {
                  await reply(
                    "Questo messaggio non è di tipo 'visualizza una volta'."
                  );
                  break;
                }

                const mediaType = ["imageMessage", "videoMessage", "audioMessage"]
                  .find(key => inner[key]);

                if (!mediaType) {
                  await reply("Tipo di media non supportato.");
                  break;
                }

                const media = inner[mediaType];

                try {
                  const buffer = await currentSock.downloadMediaMessage(
                    {
                      message: inner,
                      key: {
                        remoteJid: chat,
                        id: quotedId,
                        fromMe: false,
                        participant: quotedParticipant
                      }
                    },
                    "buffer",
                    {}
                  );

                  if (!buffer || !buffer.length) {
                    await reply("Media non disponibile (già scaduto).");
                    break;
                  }

                  if (mediaType === "imageMessage") {
                    await currentSock.sendMessage(chat, {
                      image: buffer,
                      caption: media.caption || ""
                    }, { quoted: msg });
                  } else if (mediaType === "videoMessage") {
                    await currentSock.sendMessage(chat, {
                      video: buffer,
                      caption: media.caption || "",
                      gifPlayback: Boolean(media.gifPlayback)
                    }, { quoted: msg });
                  } else {
                    await currentSock.sendMessage(chat, {
                      audio: buffer,
                      mimetype: media.mimetype || "audio/mp4",
                      pttv: Boolean(media.ptt)
                    }, { quoted: msg });
                  }
                } catch (error) {
                  console.error("VV ERROR:", error.message);
                  await reply(
                    "Non sono riuscito a recuperare il media (potrebbe essere scaduto)."
                  );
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
