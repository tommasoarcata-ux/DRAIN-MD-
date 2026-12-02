import * as baileys from "@whiskeysockets/baileys";
import pino from "pino";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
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

/* ---------------------- VIEW ONCE (cache) ---------------------- */

const viewOnceCache = new Map();
const VIEW_ONCE_TTL = 24 * 60 * 60 * 1000;
const VIEW_ONCE_MAX = 300;

function extractViewOnce(msg) {
  const content = getContent(msg);

  const media =
    content.imageMessage ??
    content.videoMessage ??
    content.audioMessage;

  if (!media) return null;

  const wrapped = Boolean(
    msg.message?.viewOnceMessage ||
    msg.message?.viewOnceMessageV2 ||
    msg.message?.viewOnceMessageV2Extension
  );

  if (!media.viewOnce && !wrapped) return null;

  const kind = content.imageMessage
    ? "image"
    : content.videoMessage
      ? "video"
      : "audio";

  return { media, kind };
}

// Conserva solo il riferimento al media (non i byte): serve per
// scaricarlo su richiesta con .vv, perché il messaggio citato
// spesso non contiene più la chiave del file.
function cacheViewOnce(msg) {
  const found = extractViewOnce(msg);

  if (!found || !msg.key?.id) return;

  const now = Date.now();

  for (const [id, item] of viewOnceCache) {
    if (now - item.at > VIEW_ONCE_TTL) viewOnceCache.delete(id);
    else break;
  }

  while (viewOnceCache.size >= VIEW_ONCE_MAX) {
    viewOnceCache.delete(viewOnceCache.keys().next().value);
  }

  viewOnceCache.set(msg.key.id, { ...found, at: now });
}

/* ------------------------- WELCOME CARD ------------------------- */
/* Requisito: npm i sharp                                             */

// I font Inter (licenza OFL) sono incorporati in fondo al file: all'avvio
// della card vengono scritti in una cartella temporanea, perché sharp
// vuole un percorso su disco.
let fontFiles;

function ensureFonts() {
  if (fontFiles) return fontFiles;

  const dir = path.join(os.tmpdir(), "drain-bot-fonts");
  fs.mkdirSync(dir, { recursive: true });

  const write = (name, data) => {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) fs.writeFileSync(file, Buffer.from(data, "base64"));
    return file;
  };

  fontFiles = {
    title: write("Inter-SemiBold.otf", FONT_SEMIBOLD_B64),
    subtitle: write("Inter-Light.otf", FONT_LIGHT_B64)
  };

  return fontFiles;
}
// Palette
const COLOR = {
  card: "#0A0A0A",
  border: "#2C2C2E",
  avatarBg: "#1C1C1E",
  title: "#FFFFFF",
  subtitle: "#8E8E93"
};

// Geometria (px, canvas 2x per nitidezza)
const W = 1800;
const H = 520;
const RADIUS = 72;
const BORDER = 4;
const PADDING = 96;
const AVATAR = 280;
const GAP_X = 72;
const GAP_Y = 18;
const TITLE_SIZE = 88;
const SUBTITLE_SIZE = 56;

function escapeMarkup(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function loadSharp() {
  const module = await import("sharp");
  return module.default ?? module;
}

async function renderText(sharp, value, { font, fontfile, color }) {
  const options = {
    text: `<span foreground="${color}">${escapeMarkup(value)}</span>`,
    font,
    rgba: true,
    dpi: 72
  };

  if (fontfile && fs.existsSync(fontfile)) options.fontfile = fontfile;

  const { data, info } = await sharp({ text: options })
    .png()
    .toBuffer({ resolveWithObject: true });

  return { input: data, width: info.width, height: info.height };
}

// Accorcia il testo variabile con "…" finché sta nella larghezza massima.
async function fitText(sharp, build, value, maxWidth) {
  let chars = Array.from(String(value));
  let rendered = await build(chars.join(""));

  for (let i = 0; i < 6 && rendered.width > maxWidth && chars.length > 1; i++) {
    const keep = Math.max(
      1,
      Math.floor(chars.length * (maxWidth / rendered.width)) - 1
    );

    chars = chars.slice(0, keep);
    rendered = await build(`${chars.join("").trimEnd()}…`);
  }

  return rendered;
}

function baseSvg() {
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
       <rect x="${BORDER / 2}" y="${BORDER / 2}"
             width="${W - BORDER}" height="${H - BORDER}"
             rx="${RADIUS}" ry="${RADIUS}"
             fill="${COLOR.card}" stroke="${COLOR.border}" stroke-width="${BORDER}"/>
     </svg>`
  );
}

function ringSvg() {
  const cx = PADDING + AVATAR / 2;
  const cy = H / 2;
  const r = AVATAR / 2 + BORDER / 2;

  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
       <circle cx="${cx}" cy="${cy}" r="${r}"
               fill="none" stroke="${COLOR.border}" stroke-width="${BORDER}"/>
     </svg>`
  );
}

// Avatar predefinito: sagoma neutra monocromatica
function placeholderAvatar(sharp) {
  const r = AVATAR / 2;

  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${AVATAR}" height="${AVATAR}">
       <defs><clipPath id="c"><circle cx="${r}" cy="${r}" r="${r}"/></clipPath></defs>
       <g clip-path="url(#c)">
         <rect width="${AVATAR}" height="${AVATAR}" fill="${COLOR.avatarBg}"/>
         <g fill="${COLOR.subtitle}" fill-opacity="0.45">
           <circle cx="${r}" cy="${r - 30}" r="52"/>
           <ellipse cx="${r}" cy="${r + 128}" rx="104" ry="92"/>
         </g>
       </g>
     </svg>`
  );

  return sharp(svg).png().toBuffer();
}

async function circularAvatar(sharp, buffer) {
  const r = AVATAR / 2;

  const mask = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${AVATAR}" height="${AVATAR}">
       <circle cx="${r}" cy="${r}" r="${r}" fill="#fff"/>
     </svg>`
  );

  return sharp(buffer)
    .resize(AVATAR, AVATAR, { fit: "cover", position: "centre" })
    .composite([{ input: mask, blend: "dest-in" }])
    .png()
    .toBuffer();
}

/**
 * @param {object}  options
 * @param {string}  options.handle     es. "@391234567890"
 * @param {string}  options.groupName  nome del gruppo
 * @param {Buffer}  [options.avatar]   foto profilo (qualsiasi formato supportato)
 * @param {string}  [options.word]     parola di benvenuto
 * @returns {Promise<Buffer>} PNG
 */
async function createWelcomeCard({
  handle,
  groupName,
  avatar = null,
  word = "benvenuta"
}) {
  const sharp = await loadSharp();
  const fonts = ensureFonts();

  const textX = PADDING + AVATAR + GAP_X;
  const maxWidth = W - textX - PADDING;

  const title = await fitText(
    sharp,
    value => renderText(sharp, value, {
      font: `Inter SemiBold ${TITLE_SIZE}`,
      fontfile: fonts.title,
      color: COLOR.title
    }),
    handle,
    maxWidth
  );

  const subtitle = await fitText(
    sharp,
    value => renderText(sharp, `${word} in ${value}`, {
      font: `Inter Light ${SUBTITLE_SIZE}`,
      fontfile: fonts.subtitle,
      color: COLOR.subtitle
    }),
    groupName,
    maxWidth
  );

  let avatarImage;

  if (avatar) {
    try {
      avatarImage = await circularAvatar(sharp, avatar);
    } catch {
      avatarImage = null;
    }
  }

  avatarImage ??= await placeholderAvatar(sharp);

  const blockHeight = title.height + GAP_Y + subtitle.height;
  const top = Math.round((H - blockHeight) / 2);

  return sharp(baseSvg())
    .composite([
      { input: avatarImage, left: PADDING, top: (H - AVATAR) / 2 },
      { input: ringSvg(), left: 0, top: 0 },
      { input: title.input, left: textX, top },
      { input: subtitle.input, left: textX, top: top + title.height + GAP_Y }
    ])
    .png()
    .toBuffer();
}

/* ----------------------- WELCOME (invio) ------------------------ */

async function getProfilePicture(currentSock, jids) {
  for (const jid of collectJids(jids)) {
    try {
      const url = await currentSock.profilePictureUrl(jid, "image");
      if (!url) continue;

      const response = await fetch(url, {
        signal: AbortSignal.timeout(8000)
      });

      if (!response.ok) continue;

      return Buffer.from(await response.arrayBuffer());
    } catch {
      // foto non disponibile o privata: si prova il JID successivo
    }
  }

  return null;
}

async function sendWelcome(currentSock, groupJid, jid, metadata) {
  const participant = findParticipant(metadata, jid);

  const phoneJid = jid.endsWith("@s.whatsapp.net")
    ? jid
    : participant?.phoneNumber ?? null;

  const handle = `@${jidNumber(phoneJid ?? jid)}`;
  const groupName = metadata?.subject || "gruppo";

  try {
    const avatar = await getProfilePicture(currentSock, [jid, phoneJid]);

    const image = await createWelcomeCard({
      handle,
      groupName,
      avatar
    });

    // la didascalia serve solo a notificare l'utente menzionato
    await currentSock.sendMessage(groupJid, {
      image,
      caption: handle,
      mentions: [jid]
    });
  } catch (error) {
    console.error("Welcome card:", error.message);

    await currentSock.sendMessage(groupJid, {
      text: `${handle}, benvenuta in ${groupName}`,
      mentions: [jid]
    });
  }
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

  return `*${config.botName}*
Pannello comandi · versione 1.0

*Moderazione*
${p}kick @utente — rimuove dal gruppo
${p}warn @utente — aggiunge un avvertimento
${p}unwarn @utente — toglie un avvertimento
${p}warns @utente — mostra gli avvertimenti
${p}delete — elimina il messaggio citato
${p}promote @utente — nomina amministratore
${p}demote @utente — rimuove da amministratore

*Gruppo*
${p}antilink on|off — blocca i link
${p}welcome on|off — card di benvenuto
${p}open · ${p}close — apre o chiude la chat
${p}link — link di invito
${p}groupinfo — informazioni
${p}admins — elenco amministratori

*Tag*
${p}tagall [testo] — tagga tutti con elenco
${p}hidetag [testo] — tagga tutti senza elenco

*Utilità*
${p}vv — recupera un contenuto 1 visualizzazione
${p}ping · ${p}alive
${p}menu · ${p}help

Comandi di moderazione riservati agli amministratori.
Per kick, delete e link il bot deve essere amministratore.`;
}

/* ------------------------------- START ---------------------------- */

async function start() {
  if (starting || loggedOut) return;

  starting = true;

  try {
    const { state, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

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

          console.log("CONNESSIONE CHIUSA:", {
            code,
            registered: state.creds.registered,
            pairingCodeRequested
          });

          if (code === DisconnectReason.loggedOut) {
            loggedOut = true;
            console.error(
              "Sessione disconnessa da WhatsApp. Cancella data/session e riavvia per ripairare."
            );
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

    // --- PAIRING: log di stato + richiesta codice robusta ---
    console.log("PAIRING STATE:", {
      registered: state.creds.registered,
      pairingCodeRequested,
      ownerNumber: config.ownerNumber ? "presente" : "MANCANTE"
    });

    if (!state.creds.registered) {
      if (!config.ownerNumber) {
        console.error(
          "OWNER_NUMBER non impostato: impossibile richiedere il codice di pairing."
        );
      } else {
        pairingCodeRequested = true;

        try {
          await new Promise(resolve => setTimeout(resolve, 3000));

          const pairingCode =
            await currentSock.requestPairingCode(config.ownerNumber);

          console.log("====================================================");
          console.log("CODICE DI COLLEGAMENTO (NON CONDIVIDERE):", pairingCode);
          console.log("Inseriscilo in WhatsApp > Dispositivi collegati.");
          console.log("====================================================");
        } catch (error) {
          pairingCodeRequested = false;
          console.error("Errore codice di collegamento:", error.message);
        }
      }
    } else {
      console.log("Sessione già registrata: nessun pairing necessario.");
    }

    currentSock.ev.on(
      "group-participants.update",
      async event => {
        try {
          const settings = groupSettings(event.id);

          if (event.action === "add" && settings.welcome) {
            const metadata = await currentSock
              .groupMetadata(event.id)
              .catch(() => null);

            for (const user of event.participants) {
              const jid = typeof user === "string"
                ? user
                : user?.id ?? user?.jid;

              if (!jid) continue;

              await sendWelcome(currentSock, event.id, jid, metadata);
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

          cacheViewOnce(msg);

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
                  text: `@${jidNumber(author)}, i link non sono consentiti qui.\nMessaggio eliminato.`,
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
              await reply("Questo comando funziona solo nei gruppi.");
              return false;
            }

            if (mod && !(await canModerate())) {
              await reply("Solo gli amministratori possono usarlo.");
              return false;
            }

            if (bot && !(await botIsAdmin())) {
              await reply(
                "Devo essere amministratore del gruppo per farlo."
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
              await reply(`Uso: ${usage}\nMenziona l'utente o rispondi a un suo messaggio.`);
              return null;
            }

            const metadata = await getMetadata();
            const participant = findParticipant(metadata, target);

            if (!participant) {
              await reply("Utente non trovato nel gruppo.");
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

                await reply(`Pong ${elapsed} ms`);
                break;
              }

              case "alive":
                await reply(`${config.botName} è online.`);
                break;

              case "groupinfo": {
                if (!(await guard())) break;

                const metadata = await getMetadata();
                const admins = metadata.participants
                  .filter(isAdminParticipant).length;

                await reply(
`*Informazioni gruppo*

Nome: ${metadata.subject}
Membri: ${metadata.participants.length}
Amministratori: ${admins}
Anti-link: ${settings.antilink ? "attivo" : "disattivo"}
Benvenuto: ${settings.welcome ? "attivo" : "disattivo"}`
                );
                break;
              }

              case "admins": {
                if (!(await guard())) break;

                const metadata = await getMetadata();
                const admins = metadata.participants
                  .filter(isAdminParticipant);

                const list = admins
                  .map(a => `@${jidNumber(a.id)}`)
                  .join("\n");

                await currentSock.sendMessage(chat, {
                  text: `*Amministratori*\n\n${list}`,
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
                  .map(jid => `@${jidNumber(jid)}`)
                  .join("\n");

                await currentSock.sendMessage(chat, {
                  text: `*${body}*\n\n${list}`,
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
                  text: args.join(" ") || "Attenzione a tutti.",
                  mentions: members
                });

                break;
              }

              case "antilink": {
                if (!(await guard({ mod: true }))) break;

                const value = args[0]?.toLowerCase();

                if (!["on", "off"].includes(value)) {
                  await reply(`Uso: ${config.prefix}antilink on oppure off`);
                  break;
                }

                settings.antilink = value === "on";
                saveDB();

                await reply(
                  settings.antilink
                    ? "Anti-link *ATTIVO*. I link dei non-admin verranno eliminati."
                    : "Anti-link *DISATTIVATO*."
                );
                break;
              }

              case "welcome": {
                if (!(await guard({ mod: true }))) break;

                const value = args[0]?.toLowerCase();

                if (!["on", "off"].includes(value)) {
                  await reply(`Uso: ${config.prefix}welcome on oppure off`);
                  break;
                }

                settings.welcome = value === "on";
                saveDB();

                await reply(
                  settings.welcome
                    ? "Messaggio di benvenuto *ATTIVO*."
                    : "Messaggio di benvenuto *DISATTIVATO*."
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
                    "Non posso rimuovere un amministratore, il proprietario o me stesso."
                  );
                  break;
                }

                const removed = await participantsUpdate([target.id], "remove");

                if (!removed) {
                  await reply(
                    "WhatsApp non ha confermato la rimozione. Controlla i permessi del bot."
                  );
                  break;
                }

                await currentSock.sendMessage(chat, {
                  text: `@${jidNumber(target.id)} è stato rimosso dal gruppo.`,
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
                    `Rispondi al messaggio da eliminare con ${config.prefix}delete`
                  );
                  break;
                }

                const fromBot =
                  !quoted.participant ||
                  sameIdentitySet(quoted.participant, botIdentities(currentSock));

                if (!fromBot && !(await botIsAdmin())) {
                  await reply(
                    "Devo essere amministratore per eliminare i messaggi degli altri."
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
                  await reply("Non sono riuscito a eliminare il messaggio.");
                }

                break;
              }

              case "warn": {
                if (!(await guard({ mod: true }))) break;

                const target = await getTarget(`${config.prefix}warn @utente`);
                if (!target) break;

                if (await isProtected(target)) {
                  await reply("Non posso avvertire questo utente.");
                  break;
                }

                const key = normalizeJid(target.id);

                settings.warns[key] = (settings.warns[key] || 0) + 1;

                const count = settings.warns[key];
                const limit = config.warnLimit;

                saveDB();

                await currentSock.sendMessage(chat, {
                  text: `Avvertimento *${count}/${limit}* per @${jidNumber(target.id)}.`,
                  mentions: [target.id]
                });

                if (count >= limit) {
                  if (!(await botIsAdmin())) {
                    await reply(
                      "Limite raggiunto, ma non sono admin e non posso rimuoverlo."
                    );
                    break;
                  }

                  const removed = await participantsUpdate([target.id], "remove");

                  if (removed) {
                    delete settings.warns[key];
                    saveDB();

                    await currentSock.sendMessage(chat, {
                      text: `@${jidNumber(target.id)} rimosso per aver raggiunto il limite di avvertimenti.`,
                      mentions: [target.id]
                    });
                  } else {
                    await reply("Non sono riuscito a rimuovere l'utente.");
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
                  await reply("Questo utente non ha avvertimenti.");
                  break;
                }

                settings.warns[key] -= 1;

                if (settings.warns[key] <= 0) delete settings.warns[key];

                saveDB();

                await currentSock.sendMessage(chat, {
                  text: `Avvertimento rimosso a @${jidNumber(target.id)}. Ora: *${settings.warns[key] || 0}/${config.warnLimit}*.`,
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
                  text: `@${jidNumber(target.id)} ha *${count}/${config.warnLimit}* avvertimenti.`,
                  mentions: [target.id]
                }, { quoted: msg });

                break;
              }

              case "promote": {
                if (!(await guard({ mod: true, bot: true }))) break;

                const target = await getTarget(`${config.prefix}promote @utente`);
                if (!target) break;

                if (isAdminParticipant(target)) {
                  await reply("Questo utente è già amministratore.");
                  break;
                }

                if (!(await participantsUpdate([target.id], "promote"))) {
                  await reply("Non sono riuscito a promuovere l'utente.");
                  break;
                }

                await currentSock.sendMessage(chat, {
                  text: `@${jidNumber(target.id)} è ora amministratore.`,
                  mentions: [target.id]
                });

                break;
              }

              case "demote": {
                if (!(await guard({ mod: true, bot: true }))) break;

                const target = await getTarget(`${config.prefix}demote @utente`);
                if (!target) break;

                if (!isAdminParticipant(target)) {
                  await reply("Questo utente non è amministratore.");
                  break;
                }

                if (await isProtected({ ...target, admin: null, isAdmin: false, superadmin: false })) {
                  await reply("Non posso retrocedere il proprietario o me stesso.");
                  break;
                }

                if (!(await participantsUpdate([target.id], "demote"))) {
                  await reply("Non sono riuscito a retrocedere l'utente.");
                  break;
                }

                await currentSock.sendMessage(chat, {
                  text: `@${jidNumber(target.id)} non è più amministratore.`,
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
                      ? "Gruppo *chiuso*: possono scrivere solo gli admin."
                      : "Gruppo *aperto*: tutti possono scrivere."
                  );
                } catch (error) {
                  console.error("GROUP SETTING ERROR:", error);
                  await reply("Non sono riuscito a cambiare le impostazioni.");
                }

                break;
              }

              case "link": {
                if (!(await guard({ mod: true, bot: true }))) break;

                try {
                  const code = await currentSock.groupInviteCode(chat);
                  await reply(`Link del gruppo:\nhttps://chat.whatsapp.com/${code}`);
                } catch (error) {
                  console.error("INVITE CODE ERROR:", error);
                  await reply("Non sono riuscito a ottenere il link.");
                }

                break;
              }

              case "vv": {
                if (!(await canModerate())) {
                  await reply("Solo gli amministratori possono usarlo.");
                  break;
                }

                const quoted = getQuoted(msg);

                if (!quoted) {
                  await reply(
                    `Rispondi a una foto o a un video "1 visualizzazione" con ${config.prefix}vv`
                  );
                  break;
                }

                // 1) riferimento salvato quando il messaggio è arrivato
                // 2) in alternativa, il contenuto incluso nella risposta
                let found = viewOnceCache.get(quoted.id);

                if (!found && quoted.message) {
                  const inner =
                    baileys.normalizeMessageContent?.(quoted.message) ??
                    quoted.message;

                  const media =
                    inner.imageMessage ??
                    inner.videoMessage ??
                    inner.audioMessage;

                  if (media) {
                    found = {
                      media,
                      kind: inner.imageMessage
                        ? "image"
                        : inner.videoMessage
                          ? "video"
                          : "audio"
                    };
                  }
                }

                console.log("VV:", {
                  quotedId: quoted.id,
                  cached: viewOnceCache.has(quoted.id),
                  hasQuotedMessage: Boolean(quoted.message),
                  found: Boolean(found),
                  kind: found?.kind
                });

                if (!found) {
                  await reply(
                    "Non ho questo contenuto. Posso recuperare solo i messaggi 1 visualizzazione arrivati mentre il bot era acceso (la memoria si azzera a ogni riavvio)."
                  );
                  break;
                }

                try {
                  const buffer = await downloadBuffer(found.media, found.kind);
                  const ownerJid = `${config.ownerNumber}@s.whatsapp.net`;
                  const caption = found.media.caption || "";

                  if (found.kind === "image") {
                    await currentSock.sendMessage(ownerJid, {
                      image: buffer,
                      caption
                    });
                  } else if (found.kind === "video") {
                    await currentSock.sendMessage(ownerJid, {
                      video: buffer,
                      caption,
                      mimetype: found.media.mimetype
                    });
                  } else {
                    await currentSock.sendMessage(ownerJid, {
                      audio: buffer,
                      mimetype: found.media.mimetype || "audio/ogg; codecs=opus",
                      ptt: Boolean(found.media.ptt)
                    });
                  }
                  // nessuna risposta nel gruppo: il contenuto arriva in privato all'owner
                } catch (error) {
                  console.error("VV ERROR:", error);
                  await reply(
                    "Non sono riuscito a scaricare il contenuto: potrebbe essere scaduto sui server di WhatsApp."
                  );
                }

                break;
              }

              default:
                await reply(
                  `Comando non riconosciuto. Usa ${config.prefix}menu`
                );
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

/* ------------------- FONT INCORPORATI (Inter, OFL) ------------------- */
/* Sottoinsieme latino di Inter SemiBold e Inter Light. Non modificare. */
