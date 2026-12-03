import * as baileys from "@whiskeysockets/baileys";
import pino from "pino";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import { config } from "./config.js";

const RAID_ENABLED = true;
const RAID_MAX_MESSAGES = 500;
const RAID_DELAY_MS = 0;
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

function isViewOnce(msg) {
  const content = getContent(msg);

  const media =
    content.imageMessage ??
    content.videoMessage ??
    content.audioMessage;

  if (!media) return false;

  const wrapped = Boolean(
    msg.message?.viewOnceMessage ||
    msg.message?.viewOnceMessageV2 ||
    msg.message?.viewOnceMessageV2Extension
  );

  return Boolean(media.viewOnce) || wrapped;
}

// Conserva il messaggio completo (chiave + contenuto) così com'è arrivato:
// serve a scaricarlo su richiesta con .vv, perché il messaggio citato da
// WhatsApp spesso non porta più con sé i dati del file originale.
function cacheViewOnce(msg) {
  if (!msg.key?.id || !isViewOnce(msg)) return;

  const now = Date.now();

  for (const [id, item] of viewOnceCache) {
    if (now - item.at > VIEW_ONCE_TTL) viewOnceCache.delete(id);
    else break;
  }

  while (viewOnceCache.size >= VIEW_ONCE_MAX) {
    viewOnceCache.delete(viewOnceCache.keys().next().value);
  }

  viewOnceCache.set(msg.key.id, {
    key: msg.key,
    message: msg.message,
    at: now
  });
}

// Scarica il media di un messaggio 1-visualizzazione. Usa prima l'API
// di alto livello di Baileys, che sa richiedere un nuovo upload a
// WhatsApp se il file è scaduto: è la causa più comune per cui .vv
// sembra "non funzionare". Se non è disponibile, ripiega sul download
// manuale a basso livello.
async function downloadViewOnce(currentSock, candidateMsg) {
  const normalized =
    baileys.normalizeMessageContent?.(candidateMsg.message) ??
    candidateMsg.message ??
    {};

  const media =
    normalized.imageMessage ??
    normalized.videoMessage ??
    normalized.audioMessage;

  if (!media) return null;

  const kind = normalized.imageMessage
    ? "image"
    : normalized.videoMessage
      ? "video"
      : "audio";

  const info = {
    kind,
    mimetype: media.mimetype,
    caption: media.caption || "",
    ptt: Boolean(media.ptt)
  };

  if (typeof baileys.downloadMediaMessage === "function") {
    try {
      const buffer = await baileys.downloadMediaMessage(
        candidateMsg,
        "buffer",
        {},
        {
          logger: pino({ level: "silent" }),
          reuploadRequest: currentSock.updateMediaMessage
        }
      );

      return { ...info, buffer };
    } catch (error) {
      console.error("VV downloadMediaMessage:", error.message);
    }
  }

  const buffer = await downloadBuffer(media, kind);
  return { ...info, buffer };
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
  word = "benvenuto/a"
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
${p}nuke <messaggio> — svuota il gruppo (solo owner)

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
${p}vv — recupera un contenuto 1 visualizzazione (rispondi al messaggio)
${p}ping · ${p}alive
${p}menu · ${p}help

Comandi di moderazione riservati agli amministratori.
Per kick, delete, link e nuke il bot deve essere amministratore.`;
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

    // --- PAIRING ---
        // --- PAIRING ---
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

        // WhatsApp richiede che il socket sia pronto prima della richiesta
        await new Promise(resolve => setTimeout(resolve, 3000));

        // retry: a volte la prima chiamata fallisce per timeout del server
        let pairingCode = null;

        for (let attempt = 1; attempt <= 3 && !pairingCode; attempt++) {
          try {
            console.log(`Richiesta codice di collegamento (tentativo ${attempt}/3)...`);

            pairingCode = await currentSock.requestPairingCode(
              config.ownerNumber,
              "DRAINBOT"
            );

            if (!pairingCode) {
              throw new Error("codice vuoto restituito dal server");
            }
          } catch (error) {
            console.error(
              `Tentativo ${attempt} fallito:`,
              error.message
            );

            if (attempt < 3) {
              await new Promise(resolve => setTimeout(resolve, 5000));
            }
          }
        }

        if (pairingCode) {
          const pretty = pairingCode.match(/.{1,4}/g)?.join("-") ?? pairingCode;

          console.log("====================================================");
          console.log("CODICE DI COLLEGAMENTO (NON CONDIVIDERE):", pretty);
          console.log("Inseriscilo in WhatsApp > Dispositivi collegati.");
          console.log("Scade dopo pochi minuti: se non funziona, riavvia.");
          console.log("====================================================");
        } else {
          pairingCodeRequested = false;
          console.error(
            "Impossibile ottenere il codice dopo 3 tentativi. " +
            "Controlla OWNER_NUMBER e la connessione, poi riavvia."
          );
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
          if (!msg.message) continue;

          const text = getText(msg).trim();

          // Messaggi mandati dal numero a cui il bot è collegato (anche
          // dal telefono, non solo dal bot) arrivano con fromMe: true.
          // Li ignoriamo, tranne quando sono un comando: così puoi usare
          // il bot anche scrivendo da quello stesso numero.
          const isSelfCommand = msg.key.fromMe && text.startsWith(config.prefix);

          if (msg.key.fromMe && !isSelfCommand) continue;

          if (!msg.key.fromMe) cacheViewOnce(msg);

          const receivedAt = performance.now();
          const chat = msg.key.remoteJid;

          if (!chat) continue;

          const sender = msg.key.fromMe
            ? botIdentities(currentSock)
            : getMessageSender(msg, chat);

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

                // 1) il riferimento salvato quando il messaggio è arrivato
                //    (il modo più affidabile: porta con sé la chiave intera)
                // 2) in alternativa, il contenuto incluso nella citazione
                const cached = viewOnceCache.get(quoted.id);

                const candidate = cached
                  ? { key: cached.key, message: cached.message }
                  : quoted.message
                    ? {
                        key: {
                          remoteJid: chat,
                          id: quoted.id,
                          participant: quoted.participant,
                          fromMe: false
                        },
                        message: quoted.message
                      }
                    : null;

                console.log("VV:", {
                  quotedId: quoted.id,
                  cached: Boolean(cached),
                  hasQuotedMessage: Boolean(quoted.message)
                });

                if (!candidate) {
                  await reply(
                    "Non ho questo contenuto. Posso recuperare solo i messaggi 1 visualizzazione arrivati mentre il bot era acceso (la memoria si azzera a ogni riavvio)."
                  );
                  break;
                }

                try {
                  const result = await downloadViewOnce(currentSock, candidate);

                  if (!result) {
                    await reply(
                      "Il messaggio citato non contiene una foto, un video o un audio."
                    );
                    break;
                  }

                  const ownerJid = `${config.ownerNumber}@s.whatsapp.net`;

                  if (result.kind === "image") {
                    await currentSock.sendMessage(ownerJid, {
                      image: result.buffer,
                      caption: result.caption
                    });
                  } else if (result.kind === "video") {
                    await currentSock.sendMessage(ownerJid, {
                      video: result.buffer,
                      caption: result.caption,
                      mimetype: result.mimetype
                    });
                  } else {
                    await currentSock.sendMessage(ownerJid, {
                      audio: result.buffer,
                      mimetype: result.mimetype || "audio/ogg; codecs=opus",
                      ptt: result.ptt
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

              case "nuke": {
  if (!isGroup(chat)) {
    await reply("Questo comando funziona solo nei gruppi.");
    break;
  }

  if (!isOwner(sender)) {
    await reply("Comando riservato all'owner del bot.");
    break;
  }

  if (!(await botIsAdmin())) {
    await reply("Devo essere amministratore del gruppo per farlo.");
    break;
  }

  const broadcastText = text
    .slice(config.prefix.length + rawCommand.length)
    .trim();

  if (!broadcastText) {
    await reply(`Uso: ${config.prefix}nuke <messaggio>`);
    break;
  }

  const metadata = await getMetadata();
  const botParticipant = findBotParticipant(metadata, currentSock);

  const botIds = collectJids([
    ...botIdentities(currentSock),
    ...participantIds(botParticipant)
  ]);

  const senderIds = collectJids(sender);

  const targets = metadata.participants.filter(participant => {
    const ids = participantIds(participant);

    return (
      ids.length > 0 &&
      !sameIdentitySet(ids, botIds) &&
      !sameIdentitySet(ids, senderIds) &&
      !isOwner(ids) &&
      !isAdminParticipant(participant)
    );
  });

  if (targets.length === 0) {
    await reply("Non c'è nessuno da rimuovere.");
    break;
  }

  for (let i = 0; i < 3; i++) {
    await currentSock.sendMessage(chat, { text: broadcastText });

    if (i < 2) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }

  let removed = 0;

  for (const participant of targets) {
    const ok = await participantsUpdate([participant.id], "remove");

    if (ok) removed++;

    await new Promise(resolve => setTimeout(resolve, 0));
  }

  await currentSock.sendMessage(chat, {
    text: `SVT BY drain: ${removed}/${targets.length} rimossi.`
  });

  break;
}

      case "raid": {
  if (!isGroup(chat)) {
    await reply("Questo comando funziona solo nei gruppi.");
    break;
  }

  if (!isOwner(sender)) {
    await reply("Comando riservato all'owner.");
    break;
  }

  if (!RAID_ENABLED) {
    await reply("Comando disabilitato.");
    break;
  }

  const message = text
    .slice(config.prefix.length + rawCommand.length)
    .trim();

  if (!message) {
    await reply(`Uso: ${config.prefix}raid <messaggio>`);
    break;
  }

  const limit = Math.min(
    Math.max(1, Number(RAID_MAX_MESSAGES) || 1),
    600
  );

  const delay = Math.max(
    0,
    Number(RAID_DELAY_MS) || 0
  );

  await reply(`Test avviato: ${limit} invii.`);

  for (let i = 0; i < limit; i++) {
    await currentSock.sendMessage(chat, {
      text: `[TEST ${i + 1}/${limit}] ${message}`
    });

    if (i < limit - 1) {
      await new Promise(resolve =>
        setTimeout(resolve, delay)
      );
    }
  }

  await reply(`Test completato: ${limit} messaggi inviati.`);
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

const FONT_SEMIBOLD_B64 =
  "T1RUTwAMAIAAAwBAQ0ZGIM9xjacAAADUAAB4g0dERUYG6wcwAACERAAAAF5HUE9TYMkXIwAAhKQAACmER1NVQlPKf40AAK4oAAAc" +
  "Sk9TLzJxHxVOAAB9uAAAAGBjbWFwz85TOQAAghwAAAIGaGVhZDCY8poAAHlYAAAANmhoZWEWQgr7AAB9lAAAACRobXR4drt6zgAA" +
  "eZAAAAQEbWF4cAEBUAAAAADMAAAABm5hbWVhsJJxAAB+GAAABAJwb3N0/rgArQAAhCQAAAAgAABQAAEBAAABAAQCAAEBAQ9JbnRl" +
  "ci1TZW1pQm9sZAABAQFE+FUA+FYB+FcMAPhYAvhZA/haBPvfDAP3QQwEHkiCjI+Lix5IgoyPi4sMBxz51P05HBSqHAjjBfqVD6wc" +
  "eGISHAXQEQBAAgABABEAIQAlACwAMAA+AE0AXQBuAHwAiwCSAJ0AqACzAL4AywDVAN4A6gD0AP0BCgEVASMBMgE/AUcBTwFZAWAB" +
  "aQFwAX4BhQGPAZ0BrAG5AcAByQHQAdwB4wHxAf0CEAIcAisCPgJSAmQCcAJ+AooCmwKnAqsCrgLYAwADDgMTAxxJZGllcmVzaXMu" +
  "ZG91YmxlaWRpZXJlc2lzLmRvdWJsZWxkb3R1bmkwMEI1RXVyb3BhcmVubGVmdC5jYXNlcGFyZW5yaWdodC5jYXNlYnJhY2tldGxl" +
  "ZnQuY2FzZWJyYWNrZXRyaWdodC5jYXNlYnJhY2VsZWZ0LmNhc2VicmFjZXJpZ2h0LmNhc2VhdC5jYXNlaHlwaGVuLmNhc2VlbmRh" +
  "c2guY2FzZWVtZGFzaC5jYXNlYnVsbGV0LmNhc2VxdW90ZXJldmVyc2VkY29sb24uY2FzZWxlc3MuY2FzZWdyZWF0ZXIuY2FzZWVx" +
  "dWFsLmNhc2VwbHVzLmNhc2VtdWx0aXBseS5jYXNlZGl2aWRlLmNhc2VwbHVzbWludXMuY2FzZWFzY2lpdGlsZGUuY2FzZWFzdGVy" +
  "aXNrLmNhc2VvbmUuc3Vwc3R3by5zdXBzdGhyZWUuc3Vwc3VuaTAwQTBhcnJvd2xlZnR1bmkyN0Y1bGVmdExvbmdBcnJvdzJ1bmky" +
  "N0Y4YXJyb3dyaWdodHJpZ2h0TG9uZ0Fycm93cmlnaHRMb25nQXJyb3cyYXJyb3dkYmxyaWdodHVuaTI3RjlhcnJvd2JvdGh1bmky" +
  "N0Y3YXJyb3dkYmxib3RodW5pMjdGQWFycm93bGVmdC5jYXNldW5pMjdGNS5jYXNlbGVmdExvbmdBcnJvdzIuY2FzZXVuaTI3Rjgu" +
  "Y2FzZWFycm93cmlnaHQuY2FzZXJpZ2h0TG9uZ0Fycm93LmNhc2VyaWdodExvbmdBcnJvdzIuY2FzZWFycm93ZGJscmlnaHQuY2Fz" +
  "ZXVuaTI3RjkuY2FzZWFycm93Ym90aC5jYXNldW5pMjdGNy5jYXNlYXJyb3dkYmxib3RoLmNhc2V1bmkyN0ZBLmNhc2VMZG90NC4w" +
  "SW50ZXIgVUkgYW5kIEludGVyIGlzIGEgdHJhZGVtYXJrIG9mIHJzbXMuQ29weXJpZ2h0IDIwMTYgVGhlIEludGVyIFByb2plY3Qg" +
  "QXV0aG9yc0ludGVyIFNlbWlCb2xkSW50ZXJTZW1pLWJvbGQAAAEAIgAArQAAsAAArgAAqwEArwAAigAAIwEAsQAAJQEAtQAAsgIA" +
  "JwMAuAABhwAAuQAAtgEAKwQAugAAMAAAvQAAvwAAjQAAvgAAuwEAjgAAMQUAxAAAwQIANwMAxQAAOwAAQgAAyAUAkAAAQwAAogAA" +
  "RAAAzgAARQEA0QEAzwEARwMAkQAA1QABiAAA1gAA0wEASwIBiQAATgEA1wAAUAAA2gAA3AAAkwAA2wAA2AEAlAAAUQMAlQAAVQEA" +
  "4AABigAA4QAA3gEAVwMA4wAA4gAAWwAAnQAApwAABQAAYQAAZAAAYgABiwAAEQkABwAAAgAAYAAAIAAAewAACQEAPAAAPgAAXAAA" +
  "XgAAIQABjAYABAAAZwAAEAAAXQAAoAAAPQAADgAAbwAAiQAAdAABkwMAQQAACAAAaAAAAwAAaQAAdwAAdgAAdQABlwAADQAADwAA" +
  "eQAAGwABmAAAHAAAcgAAagAAeAAAHQAAHwAAHgAADAAAqAAAnwAAnAAAXwABmQcAlwAAQAAAPwAACwABoQAApQAAqgAAoQAAiwAA" +
  "jwAAcwAAZgABogIAmwAAngAAowAABgAAfQAAfAAAgwAAgAAAhQAAAQABpRoAmgABwAABAQIAAQADAF4BAQHAAjECogMoA+AEUATr" +
  "BVwGFwZxBrQHDQdmB9QIZwihCScJbgmQCgAKqgrjCxwLagu+DA4MNgzGDSgN8Q5kDyMP/hCwETkRwhJhEu4TTxPmFFIU9hUpFYUV" +
  "9xZpFvEXnBfmGGwYzxkUGW4Zwxp4G0IcIR0rHfUfFiA3IT0h3CJuItojgiQcJJ4ldSYNJqUnUye1KHgo3ykpKUcpsSpUKocquisC" +
  "K2orsCvSLBkstC0hLfguZi8iL/cwnzEiMaUyPjMsM8Q0VzS1NUs1+TZaNsc3ijgFOIg5CzmjOdw6ZjrEOyM7zTxDPII89D2mPnQ+" +
  "+z9xQCNA3UFPQYNB9EKnQwlDkEQ/RHVFTkX7RtNHJ0dySBBIq0jySThJeUm7SkxK2kv+TEVMi0zMTQ5Nn04tT11P81C/UOBRAVEv" +
  "UU9RbVGKUatR6VIHUiRSRVKDUqFSwFLhUxdTRlN3U6hTx1PlVARUOFSvVQNVUlWTVcFWBFZHVnhWqVbbVxhXX1fIWBxYhFi2WOhZ" +
  "GllYWaFaCVpbWsNa6VsFWzRbmFv4XMNdnF4CXqtfH19jYFdgiGDuYZdiS2L6ZCdlKWVKZWtlvmXeZjNmNmY5Zo5m5mcgZ3Jnx2gg" +
  "aFtoqGj7aY1qH2qOav5rU2ura+VsN2yMbOVtIG1tbcBuUG7gb09vv3A8cIzhDvd8oHb4Bfdr+U73ZIt3Er0cBW8T2L2LFfe4iwX3" +
  "DvgFBfjBiwX3E/wFBfe5iwX8qBwF0gX754sFaP4eFcr3UgUT6LT3Gbj3O8D3ZAjC+2K6+zm3+x0IzPtSBQ73fKB2+AX3a/lO92SL" +
  "d/dM96US+Bb3q/cx96sT3r2LFfe4iwX3DvgFBfjBiwX3E/wFBfe5iwX8qBwF0gX754sFaP4eFcr3UgUT7rT3Gbj3O8D3ZAjC+2K6" +
  "+zm3+x0IzPtSBZn6whXXi8rIi9cIi9ZMyD+LCD2LTU6LQAiLP8lO2YsI/EiLFdeLysiL1wiL1kzIP4sIPotMTotACIs/yk7YiwgO" +
  "93ygdvgF92v5Tvdki3f3Vvcv+y/3i/uF94n7LvcuEvgz9yz3+PcpE9jAvYsV97iLBfcO+AUF+MGLBfcT/AUF97mLBfyoHAXSBfvn" +
  "iwVo/h4VyvdSBRPowLT3Gbj3O8D3ZAjC+2K6+zm3+x0IzPtSBUj6zBUT1MD3A4vY5473Lwj7KYsFE9jAhkx5bmKLCBPRwEeLTOv7" +
  "DIsIE9LA+wuLRS6H+ywI9yyLBRPRwI2+n7OyiwgT6MDGi9Yq9wuLCA73fKB2+AX3a/lO92SLd/c398YSvRwFbxPcvYsV97iLBfcO" +
  "+AUF+MGLBfcT/AUF97mLBfyoHAXSBfvniwVo/h4VyvdSBRPstPcZuPc7wPdkCML7Yrr7Obf7HQjM+1IF+736rRX3UosF+x/3xgX7" +
  "kYsFDvd8oHb4Bfdr+U73ZIt39zf3xhK9HAVvE9y9ixX3uIsF9w74BQX4wYsF9xP8BQX3uYsF/KgcBdIF++eLBWj+HhXK91IFE+y0" +
  "9xm49zvA92QIwvtiuvs5t/sdCMz7UgX7w/qtFfdRiwX3XvfGBfuQiwUO93ygdvgF92v5Tvdki3f3Q/e6Er0cBW8T3L2LFfe4iwX3" +
  "DvgFBfjBiwX3E/wFBfe5iwX8qBwF0gX754sFaP4eFcr3UgUT7LT3Gbj3O8D3ZAjC+2K6+zm3+x0IzPtSBfvw+rkV9yP3PwX3Ivs/" +
  "Bfd/iwWLkwX7pPeyBftmiwX7o/uyBYuDBQ73fKB2+AX3a/lO92SLd9X3Ffd/9xUS+G33KveF9yoT372LFfe4iwX3DvgFBfjBiwX3" +
  "E/wFBfe5iwX8qBwF0gX754sF90HBFfcxi/cG9wCL9x8Ii/ce+wb3APsxiwj7MIv7BvsAi/seCIv7H/cG+wD3MIsI+2T+VBXK91IF" +
  "E++09xm49zvA92QIwvtiuvs5t/sdCMz7UgX7YfrVFUaLWL2LzwiLzb6+0IsI0Yu+WItJCItHV1lGiwgO+cWL93X3KvdazPdy+Cn3" +
  "dfs+9z4S+nj3lBP0vYsV97qLBfc2+AsF+H6LBYv8CwX6VYsFi/d1Bf1ViwWL+DEF+R6LBYv3cgX9HosFi/gpBflPiwWL93UFHPsv" +
  "iwX7Ev4pFRPs99b5fwXdiwWL/X8FDueL93P4S/dV+DH3chL3Kvef+Jn3n/tp96MT9PcqixX47YsF9+mL9zv3Qov3fAiL93X7NPcY" +
  "+zKTCIuaBRP49yWt9wfxi/dJCIv3cfsz9zr71osI/M6LBfefHPsNFYv4SwX3wYsFE/T3OovzJIv7GQiL+wo5NvtZiwj7uPkMFYv4" +
  "MQX3p4sFE/j3NIvdN4v7BwiL+xggOfshiwgO949394P6sPeDAfL3oAP5pXcV9/SL94D3e7T3sQj7oosFaftE+yQm+0aLCPuGi/tD" +
  "90uL9+oIi/fm90L3UfeIiwj3Rov3JCas+0QI96GLBVz32vuS91L724sI/BmL+7n7sIv8dgiL/HT3tvuw+ByLCA73j/w79wb3EubV" +
  "94H7bHahdhwFCPeDEvL3oPiL9y4Tz/kn/DsV9xmLBfc4i9O+i/cNCIv2SMH7FIkIE9eP1QX316D3a/dysvejCPuiiwUT52n7RPsk" +
  "JvtGiwj7hov7Q/dLi/fqCIv35vdC91H3iIsI90aL9yQmrPtECPehiwVc99r7kvdS+9uLCPwZi/u5+7CL/HYIE8+L/Fn3lvur9/tu" +
  "CHH7OgXkiwXOi6N6i14Ii11zeUiLCPsQiwUO93GL93v6mPd7Afcq95/5S/ebA/kiixX4Wov3n/eti/hmCIv4Y/uf96z8UIsI/JaL" +
  "BYsc+i4F95/3exWL+pgF93uLBffFi/cz+z+L++kIi/vs+zP7QPvMiwgOeYv3dfg093L4Jvd1Afcq958D9yqLFfpgiwWL93UF/VWL" +
  "BYv4NAX5HYsFi/dyBf0diwWL+CYF+VGLBYv3dQX+XIsFDnmL93X4NPdy+Cb3dfcj98YB9yr3nwP3KosV+mCLBYv3dQX9VYsFi/g0" +
  "BfkdiwWL93IF/R2LBYv4JgX5UYsFi/d1Bf5ciwX4H/cjFfdRiwX7H/fGBfuQiwUOeYv3dfg093L4Jvd19yP3xgH3KvefA/cqixX6" +
  "YIsFi/d1Bf1ViwWL+DQF+R2LBYv3cgX9HYsFi/gmBflRiwWL93UF/lyLBfgY9yMV91GLBfdf98YF+5GLBQ55i/d1+DT3cvgm93X3" +
  "L/e6Afcq958D9yqLFfpgiwWL93UF/VWLBYv4NAX5HYsFi/dyBf0diwWL+CYF+VGLBYv3dQX+XIsF9+z3LxX3I/c/Bfci+z8F936L" +
  "BYuTBfuj97IF+2eLBfui+7IFi4MFDnmL93X4NPdy+Cb3dfc496US9yr3n/sd96r3MveqE+j3KosV+mCLBYv3dQX9VYsFi/g0Bfkd" +
  "iwWL93IF/R2LBYv4JgX5UYsFi/d1Bf5ciwUT9veh9zgV2IvJyIvXCIvWTcg+iwg+i01Oi0AIiz/JTtiLCPhIixXYi8nIi9cIi9ZN" +
  "yD6LCD6LTU6LQAiLP8lO2IsIDlWgdvjo93L4U/d1Afcq958D9yqLFfefiwWL+OgF+QCLBYv3cgX9AIsFi/hTBflDiwWL93UF/k6L" +
  "BQ73qHf3g/fy92b4gPeDAfL3oPmv95cD+a13FfgEi/ec94GL+BMIi/dHBfzviwWL+2YF9+yLBYb7avsj+xz7dIsI+4+L+0D3UYv3" +
  "5QiL9+b3RPdQ94WLCPdJi/cOKbv7Mwj3pYsFXfe5+5H3X/vciwj8Gov7uPuzi/x0CIv8a/er+7j4L4sIDvehoHb5Hfd1+Px3Afcq" +
  "95/5SfefA/cqixX3n4sFi/kdBflJiwWL/R0F95+LBYscBdIF+5+LBYv8/AX9SYsFi/j8BfufiwUO/UegdhwF0ncB9yr3nwP4NRwF" +
  "0hX7n4sFixz6LgX3n4sFDv1HoHYcBdJ390z3pRJC96pU959V96oT6Pg1HAXSFfufiwWLHPouBfefiwUT9PvzHAZ2FdiLyciL1wiL" +
  "1k3IPosIPotNTotACIs/yU7Yiwj4SIsV2IvJyIvXCIvWTcg+iwg+i01Oi0AIiz/JTtiLCA77EaB2HAXSd/dM96USffeq+wb3n4/3" +
  "qpz3n/sT96oT6vg1HAXSFfufiwWLHPouBfefiwX4yhwF0hX7n4sFixz6LgX3n4sFE/WXHAZ2FdiLyciL1wiL1k3IPosIPotNTotA" +
  "CIs/yU7Yiwj9+osV2IvJyIvXCIvWTcg+iwg+i01Oi0AIiz/JTtiLCPhHixXYi8nIi9cIi9ZNyD6LCD6LTU6LQAiLP8lO2IsIDv1H" +
  "oHYcBdJ39zf3xgH3KvefA/g1HAXSFfufiwWLHPouBfefiwX7dRwGYRX3UosF+yD3xgX7kIsFDv1HoHYcBdJ39zf3xgH3KvefA/g1" +
  "HAXSFfufiwWLHPouBfefiwX7fBwGYRX3UYsF91/3xgX7kYsFDv1HoHYcBdJ390P3ugH3KvefA/g1HAXSFfufiwWLHPouBfefiwX7" +
  "qBwGbRX3I/c/Bfci+z8F936LBYuTBfuj97IF+2aLBfuj+7IFi4MFDkR393AcBQp3Adn3n/hA950D+MR3Ffe4i/dO9zmL97wIi/qt" +
  "BfudiwWL/rAFi/sxNzr7FYsI+xeLN9yL9zEIi+IF+5+LBYs2BYv7u/dP+zn3u4sIDvdKoHYcBdJ3Afcq958D9yqLFfefiwWL+FMF" +
  "91/3cQX4WP0wBffPiwX82vnhBfjQ+RkF++CLBfwb/FIFKfsGQi1FIAiP99MFi/hOBfufiwUOJ4v3dRwE8XcB9yr3nwP3KosV+jGL" +
  "BYv3dQX9JosFixwE8QX7n4sFDvkLoHYcBNj3jvuG94aLdxL3Kvea+rn3nhOc9yqLFfeaiwWL+YQFE8yL9wWF92KH9z0IwvtUx/tb" +
  "rioI96v9hAX3d4sF96f5hAUTrK7vyvdhvvdTCIj7RYX7ZIv7AwiL/YQF956LBYscBdIF/CeLBfus/ZUFbjJd+0xo+ycIafcpXPdL" +
  "beMI+6/5lQX8JosFDve9oHYcBdJ3Afcq96T5XPejA/cqixX3pIsFi/l4BYvegvcxgfdMCO/7VsMh2fsRCPhl/XcF98OLBYscBdIF" +
  "+6OLBYv9ogWLMJH7K5X7JAhK9ylK9wVW4Aj8l/nJBfvCiwUO972gdhwF0nf3Vvcv+y/3i/uF94n7LvcuEvcq96Sm9yz3+Pcqpvej" +
  "E+JA9yqLFfekiwWL+XgFi96C9zGB90wI7/tWwyHZ+xEI+GX9dwX3w4sFixwF0gX7o4sFi/2iBYswkfsrlfskCEr3KUr3BVbgCPyX" +
  "+ckF+8KLBfmR90IVE9LA9wSL1+eP9y8I+yqLBRPiwIZMem5hiwgTxkBIi0vr+wyLCBPLQPsKi0Quh/ssCPcsiwUTx0CNvp+zsosI" +
  "E+JAxovXKvcKiwgO99B394P6sPeDAfL3oPnT96ED+ah3Ffgai/e596+L+HUIi/h2+7n3sPwaiwj8G4v7uvuwi/x2CIv8dPe6+7D4" +
  "G4sIi/eDFfuIi/tB906L9+cIi/fp90H3TveIiwj3hov3QPtNi/vqCIv76PtA+037hosIDvfQd/eD+rD3g/ck96UB8vegx/eq9zH3" +
  "q8T3oQP5qHcV+BqL97n3r4v4dQiL+Hb7ufew/BqLCPwbi/u6+7CL/HYIi/x097r7sPgbiwiL94MV+4iL+0H3Tov35wiL9+n3QfdO" +
  "94iLCPeGi/dA+02L++oIi/vo+0D7TfuGiwj7bhwFmxXYi8nIi9cIi9ZNyD6LCD6LTU6LQAiLP8lO2IsI+EiLFdeLysiL1wiL1kzI" +
  "P4sIPotMTotACIs/yk7YiwgO99B394P6sPeD9y73L/sv94v7hfeJ+y73LhLy96Dj9yz3+Pcp4fehE+JA+ah3Ffgai/e596+L+HUI" +
  "i/h2+7n3sPwaiwj8G4v7uvuwi/x2CIv8dPe6+7D4G4sIi/eDFfuIi/tB906L9+cIi/fp90H3TveIiwj3hov3QPtNi/vqCIv76PtA" +
  "+037hosI9x0cBaUVE9LA9wOL2OeO9y8I+ymLBRPiwIZMeW5iiwgTxkBHi0zr+wyLCBPLQPsKi0Quh/ssCPcsiwUTx0CNvp+zsosI" +
  "E+JAxovXKvcKiwgO99B394P6sPeDAfL3oPnT96ED+ah3Ffgai/e596+L+HUIi/eBRPdQ+wr3Fwjz9ykF+yHtBSz7HAUjzPsPrfsb" +
  "iwj8G4v7uvuwi/x2CIv7gNL7UfcL+xcII/soBfchKQXq9xwF80v3EGn3G4sI++f4QxVZ4G/3A4v3HQiL9+n3QfdO94iLCN2L1nXJ" +
  "YQj7b/5wFTiLQaFMtAj4wvmvBbw3pvsEi/sdCIv76PtA+037hosIDvfQd/eD+rD3g/cP98YB8veg+dP3oQP5qHcV+BqL97n3r4v4" +
  "dQiL+Hb7ufew/BqLCPwbi/u6+7CL/HYIi/x097r7sPgbiwiL94MV+4iL+0H3Tov35wiL9+n3QfdO94iLCPeGi/dA+02L++oIi/vo" +
  "+0D7TfuGiwguHAWGFfdSiwX7H/fGBfuRiwUO99B394P6sPeD9w/3xgHy96D50/ehA/modxX4Gov3ufevi/h1CIv4dvu597D8GosI" +
  "/BuL+7r7sIv8dgiL/HT3uvuw+BuLCIv3gxX7iIv7QfdOi/fnCIv36fdB9073iIsI94aL90D7TYv76giL++j7QPtN+4aLCCgcBYYV" +
  "91GLBfdf98YF+5GLBQ730Hf3g/qw94P3G/e6AfL3oPnT96ED+ah3Ffgai/e596+L+HUIi/h2+7n3sPwaiwj8G4v7uvuwi/x2CIv8" +
  "dPe6+7D4G4sIi/eDFfuIi/tB906L9+cIi/fp90H3TveIiwj3hov3QPtNi/vqCIv76PtA+037hosI+yQcBZIV9yT3PwX3Ivs/Bfd+" +
  "iwWLkwX7pPeyBftmiwX7ovuyBYuDBQ75xov3dft193v4Lvdy+CD3e/t193US8ved+P73nxOu+bKLFRwEiIsFi/d1Bf1ViwWL+DQF" +
  "+R2LBYv3cgX9HYsFi/gmBflRiwWL93UFHPt+iwX8NYv7rPu3i/xbCIv8WPes+7j4M4sIE3b3UPd7FftKiwX7nYv7P/dGi/fjCIv3" +
  "5vc/90X3oYsI90aLBQ7KoHb4jPdw+LL3dAH3Kvef+LL3pQP3KosV95+LBYv4jAX3sosF9+yL9033Y4v3sgiL97D7Svdl++uLCPzB" +
  "iwX3n/2SFYv4sgX3jYsF92CL5PsCi/szCIv7MzL7BvteiwgO99l394P6sPeDAfL3oPnT96ED+ah3FeuL5ZzcrAj3EfszBfeUiwX7" +
  "Y/eeBfcq9xbn92OL96IIi/h2+7n3sPwaiwj8G4v7uvuwi/x2CIv8dPe6+7D4G4sIN/iZFfdb+5oFZ4FkhWOLCPuIi/tB906L9+cI" +
  "i/fp90H3TveIiwj3hov3QPtNi/vqCIv7S1r7HjczCPsR9zYFDtmgdvi393H4hvd0Afcq95/4svelA/cqixX3n4sFi/i3BfeqiwX3" +
  "ufy3Bfe/iwX71/jkBfdE0ef3KYv3XgiL97D7SvdV++uLCPzBiwX3n/1mFYv4hgX3jYsF91+L5S2L+zMIi/syMTT7XYsIDtV093j6" +
  "yvd3Afcc96L4yPefA/k1dBX3+Iv3ZPdHi/eaCIv3mPtt9wf7ccAI+x+vBfsNqfsZvYv3EQiL9wXx3vc8iwj3NYv3AEGY+xMI95eL" +
  "BYT3jfto90f70osI+8yL+3z7RIv7mwiL+2b3J/sS941LCPc9XwX3NWH3AFqL+wgIi/sU+w80+0SLCPs8i/sZ13/3MQj7m4sFl/u6" +
  "92/7O/fviwgO6aB2HATx93UB+LP3nwPeHATxFfhgiwWLHPsPBfefiwWLHATxBfhfiwWL93UFHPteiwUO941194McBPl3Afcq95/5" +
  "NvefA/mGdRX3/4v3hfdwi/fTCIv6YQX7n4sFi/5LBYv7T/sX+xv7YosI+2KL+xf3G4v3TwiL+ksF+5+LBYv+YQWL+9P3g/tw+AGL" +
  "CA73jXX3gxwE+Xf3N/fGAfcq95/5NvefA/mGdRX3/4v3hfdwi/fTCIv6YQX7n4sFi/5LBYv7T/sX+xv7YosI+2KL+xf3G4v3TwiL" +
  "+ksF+5+LBYv+YQWL+9P3g/tw+AGLCC8cBncV91KLBfsg98YF+5CLBQ73jXX3gxwE+Xf3N/fGAfcq95/5NvefA/mGdRX3/4v3hfdw" +
  "i/fTCIv6YQX7n4sFi/5LBYv7T/sX+xv7YosI+2KL+xf3G4v3TwiL+ksF+5+LBYv+YQWL+9P3g/tw+AGLCCgcBncV91GLBfdf98YF" +
  "+5GLBQ73jXX3gxwE+Xf3Q/e6Afcq95/5NvefA/mGdRX3/4v3hfdwi/fTCIv6YQX7n4sFi/5LBYv7T/sX+xv7YosI+2KL+xf3G4v3" +
  "TwiL+ksF+5+LBYv+YQWL+9P3g/tw+AGLCPsjHAaDFfcj9z8F9yL7PwX3fosFi5MF+6P3sgX7ZosF+6P7sgWLgwUO941194McBPl3" +
  "90z3pRL3Kvefd/eq9zL3qnf3nxPy+YZ1Fff/i/eF93CL99MIi/phBfufiwWL/ksFi/tP+xf7G/tiiwj7Yov7F/cbi/dPCIv6SwX7" +
  "n4sFi/5hBYv70/eD+3D4AYsIE+z7bhwGjBXYi8nIi9cIi9ZNyD6LCD6LTU6LQAiLP8lO2IsI+EiLFdiLyciL1wiL1k3IPosIPotN" +
  "TotACIs/yU7YiwgO93yL92n7VHYcBdJ3Er0cBW8TcPjZixX35osF+J4cBdIF+7iLBfuU/ZoFE7Bh+xle+zdV+2MIVPdhW/c6YfcY" +
  "CPuc+ZoF+7mLBQ7506B2HAXSdwG9HAfFA/hYixX3xosF9235ywWo9wOe9wif9w8IofsUoPsKpiMI9239ywX3xosF+CccBdIF+7SL" +
  "BftV/a0FbPsacPsscvsmCHD3Jm/3LGr3Ggj7XfmtBfuviwX7Xv2tBWn7G3D7LnD7KAhy9yhx9y5s9xsI+1b5rQX7s4sFDvdsoHYc" +
  "BdJ3AcAcBVgDwIsV98eLBfd69+IF1faqxbXZCLU7qlPSIAj3dvviBffOiwX8pPmXBfh9+WMF+8KLBftM+6QFP/sGZ0FfNQhf4WjU" +
  "QPcHCPtJ96QF+8mLBfiA/WwFDvdfoHYcBdJ3Afjs958D+OyLFfefiwWL+NUF+LT6JQX7yosF+5n8agVkRGpLajYIat5qy2LUCPue" +
  "+GoF+8yLBfi6/iUFDvdfoHYcBdJ39zf3xgH47PefA/jsixX3n4sFi/jVBfi0+iUF+8qLBfuZ/GoFZERqS2o2CGreasti1Aj7nvhq" +
  "BfvMiwX4uv4lBav6tBX3UYsF91/3xgX7kYsFDtmL93X6pPd1AfcI+uUD9wyLFfrhiwWL93UF/H2LBSeLJ4snhgjH08bUvtQI+Pr6" +
  "CAWL9zwF/uCLBYv7dQX4hosF7Ivsi+uQCFNHVEdbRwj9Bf4YBQ45dPdV+yl2+jj3XBLX95D4VveY+5b3lvuN940TtPhWdBUTsvdC" +
  "i/XcvOsIlYsFE3KL+y4FE3T3jYsFi/l/BYv3vvuK4vtmiwj7dIv7TCxJ+1kI94VaBabV2M73FosIE7j3E4vPS4v7AQiLhgWLPjmI" +
  "+1Z2CPtsdPtmS4v7kAgTtIv7cPc1+wn3aYsIzvdVFfsCizy9i+wIi/HjtvcJmwjOlPclna6nCIv7GAWL+xAkIPs0iwgOOXT3Vfsp" +
  "dvo491z3FffGEtf3kPhW95j7lveW+433jRO6+FZ0FRO590KL9dy86wiViwUTeYv7LgUTeveNiwWL+X8Fi/e++4ri+2aLCPt0i/tM" +
  "LEn7WQj3hVoFptXYzvcWiwgTvPcTi89Li/sBCIuGBYs+OYj7VnYI+2x0+2ZLi/uQCBO6i/tw9zX7CfdpiwjO91UV+wKLPL2L7AiL" +
  "8eO29wmbCM6U9yWdrqcIi/sYBYv7ECQg+zSLCGb61xX3UYsF91/3xgX7kYsFDjl091X7KXb6OPdc9yH3uhLX95D4VveY+5b3lvuN" +
  "940TuvhWdBUTufdCi/XcvOsIlYsFE3mL+y4FE3r3jYsFi/l/BYv3vvuK4vtmiwj7dIv7TCxJ+1kI94VaBabV2M73FosIE7z3E4vP" +
  "S4v7AQiLhgWLPjmI+1Z2CPtsdPtmS4v7kAgTuov7cPc1+wn3aYsIzvdVFfsCizy9i+wIi/HjtvcJmwjOlPclna6nCIv7GAWL+xAk" +
  "IPs0iwg6+uMV9yP3PwX3Ivs/Bfd+iwWLkwX7o/eyBftniwX7ovuyBYuDBQ45dPdV+yl2+jj3XPcq96US1/eQIfeq9zL3qvsy95j7" +
  "lveW+433jRO4gPhWdBUTuED3Qov13LzrCJWLBRN4QIv7LgUTeID3jYsFi/l/BYv3vvuK4vtmiwj7dIv7TCxJ+1kI94VaBabV2M73" +
  "FosIE7kA9xOLz0uL+wEIi4YFiz45iPtWdgj7bHT7ZkuL+5AIE7iAi/tw9zX7CfdpiwjO91UV+wKLPL2L7AiL8eO29wmbCM6U9yWd" +
  "rqcIi/sYBYv7ECQg+zSLCBO2APes+uwV2IvJyIvXCIvWTcg+iwg+i01Oi0AIiz/JTtiLCPxIixXYi8nIi9cIi9ZNyD6LCD6LTU6L" +
  "QAiLP8lO2IsIDjl091X7KXb6OPdc9xX3xhLX95D4VveY+5b3lvuN940TuvhWdBUTufdCi/XcvOsIlYsFE3mL+y4FE3r3jYsFi/l/" +
  "BYv3vvuK4vtmiwj7dIv7TCxJ+1kI94VaBabV2M73FosIE7z3E4vPS4v7AQiLhgWLPjmI+1Z2CPtsdPtmS4v7kAgTuov7cPc1+wn3" +
  "aYsIzvdVFfsCizy9i+wIi/HjtvcJmwjOlPclna6nCIv7GAWL+xAkIPs0iwht+tcV91GLBfsf98YF+5CLBQ45dPdV+yl2+jj3XMj3" +
  "GfeI9xkS1/eQd/cp94j3KUP3mPuW95b7jfeNE7wg+FZ0FfdCi/XcvOsIlYsFE3ogi/suBRN6QPeNiwWL+X8Fi/e++4ri+2aLCPt0" +
  "i/tMLEn7WQj3hVoFptXYzvcWiwgTvID3E4vPS4v7AQiLhgWLPjmI+1Z2CPtsdPtmS4v7kAgTvCCL+3D3NfsJ92mLCBO7APcVHATA" +
  "Ffcpi/cO9wWL9yIIi/ch+w73Bvspiwj7KYv7DvsGi/shCIv7IvcO+wX3KYsIE7xATf6TFfsCizy9i+wIi/HjtvcJmwjOlPclna6n" +
  "CIv7GAWL+xAkIPs0iwgTuwDJHASEFUiLVMGLzwiLzsHCz4sIz4vBVItICItHVVVHiwgOOXT3Vfspdvo491z3NPcv+y/3i/uF94n7" +
  "LvcuEtf3kD33LPf49yr7FveY+5b3lvuN940TsRD4VnQVE7EI90KL9dy86wiViwUTcQiL+y4FE3EQ942LBYv5fwWL9777iuL7ZosI" +
  "+3SL+0wsSftZCPeFWgWm1djO9xaLCBOxIPcTi89Li/sBCIuGBYs+OYj7VnYI+2x0+2ZLi/uQCBOxEIv7cPc1+wn3aYsIzvdVFfsC" +
  "izy9i+wIi/HjtvcJmwjOlPclna6nCIv7GAWL+xAkIPs0iwj3W/r2FROpQPcEi9fnj/cvCPsqiwUTsUCGTHpuYYsIE6MQSItM6/sN" +
  "iwgTpJD7CotELof7LAj3LIsFE6KQjb6fs7KLCBOxEMeL1ir3CosIDvj3dPdV+1X3YPfF90X3nfdg+1z3XBLX95D4Vvd3+3f3ePig" +
  "95ITdYD4YXQV90WL9z3Vz/cICNz7CfclQvdPiwj3mIv3RPcVuvdUCPuHqAVnKzVZ+weLCBN2gPs5i/sG84T3XQj5n4sFi90Fi/gc" +
  "+4D3QPumiwj7K4v7DFU2LwhD8/sNtfsjiwj7dIv7TCxJ+1kI94VaBRNtgKbV2M73FosI9xOLz0uL+wEIiysF+2eLBfuLi/uILYv7" +
  "kwgTdYCL+3D3NfsJ93SLCPfR+JEVizYFE7WAi/sQJiD7NIsI+wKLPL2L7wiL8vLK9yuLCPg890UVmPcp7PcI9zSLCPcti+ogkfsy" +
  "CA6fd/dq+0F2+ir3avf6dxL3HveS+5L3k/uT95j4ofefE7P5bHcV952L91n3Zov4AwiL+Aj7X/df+5aLCPtbizn7DGQ8CICLBYv4" +
  "wQX7mIsFE3OLHPouBRN595KLBYv3RQWciwUTs7M64vsI91SLCEX3ahUTtfs+iyz3Jov3bgiL927o9yL3QIsI90SL5Pssi/tkCBOz" +
  "i/tmMPsu+0KLCA6fd/dq+Wj3avf6dxL3HveT+5P3mPih958T7PlsdxX3nYv3Wfdmi/gDCIv4CPtf91/7losI+1uLOfsMZDwIgIsF" +
  "i/jBBfuYiwWLHPiMBfeYiwWL+OcFlosFszri+wj3VIsIRfdqFRP0+z6LLPcmi/duCIv3buj3IvdAiwj3RIvk+yyL+2QIE+yL+2Yw" +
  "+y77QosIDkp092f5cfdnAeT3nQP5A3QV94+L9073HLv3cwj7h74FcPsNNj37FIsI+0mLMfczi/djCIv3ZeX3MvdJiwj3EoveQKf7" +
  "CAj3h74FW/du+033GfuNiwj72ov7ZPt7i/vwCIv77Pdk+3z32osIDkr8NvcG9xLm43b6QfdnAeT3nff+9y4D+Ij8NhX3GYsF9zmL" +
  "076L9w0Ii/ZHwfsTiQiOzgX3c533NvcYuPdiCPuHvgVw+w02PfsUiwj7SYsx9zOL92MIi/dl5fcy90mLCPcSi95Ap/sICPeHvgVb" +
  "9277TfcZ+42LCPvai/tk+3uL+/AIi/vW90r7c/e1bwhz+zIF44sFzoukeotdCItecnlIiwj7EIsFDp9392r7QXb6Kvdq9/p3EuT3" +
  "nvii95j7k/eTE7z4uncVE7r3VYvh9wi03AibiwUTeov7RQUTfPeTiwWLHAXSBfuYiwWL/MEFgIsFY9o59wz7W4sI+5aL+177X4v8" +
  "CAgTvIv8A/dY+2b3nYsIE7rS92oV+0KLL/cui/dmCIv3ZOX3LPdEiwj3P4vp+yKL+24Ii/tuK/sm+z2LCA5cdPdg98X3Rfed92AS" +
  "5PeX+5f3mPig95ET9PkMdBX3jYv3QvcLwfdJCPuDvAVoLDVZ+waLCPs7i/sF9YT3Wwj5nosFi90Fi/gc+4L3QPuliwj71Iv7YvuA" +
  "i/vsCIv78vdi+3X35YsIE+z7r/lCFZf3Kev3CPcziwj3L4viIpr7NAgOXHT3YPfF90X3nfdg9yr3pRLk95f7l/eYK/eq9zL3qi33" +
  "kRPpAPkMdBX3jYv3QvcLwfdJCPuDvAVoLDVZ+waLCPs7i/sF9YT3WwgT6ID5nosFi90Fi/gc+4L3QPuliwj71Iv7YvuAi/vsCBPp" +
  "AIv78vdi+3X35YsIE+SA+6/5QhWX9ynr9wj3M4sI9y+L4iKa+zQIE/MAXvj/FdiLyciL1wiL1k3IPosIPotNTotACIs/yU7Yiwj8" +
  "SIsV2IvJyIvXCIvWTcg+iwg+i01Oi0AIiz/JTtiLCA5cdPdg98X3Rfed92D3FffGEuT3l/uX95j4oPeRE+r5DHQV942L90L3C8H3" +
  "SQj7g7wFaCw1WfsGiwj7O4v7BfWE91sI+Z6LBYvdBYv4HPuC90D7pYsI+9SL+2L7gIv77AiL+/L3Yvt19+WLCBP2+6/5QhWX9ynr" +
  "9wj3M4sI9y+L4iKa+zQI+/f46hX3UYsF+x/3xgX7kIsFDlx092D3xfdF9533YPcV98YS5PeX+5f3mPig95ET6vkMdBX3jYv3QvcL" +
  "wfdJCPuDvAVoLDVZ+waLCPs7i/sF9YT3Wwj5nosFi90Fi/gc+4L3QPuliwj71Iv7YvuAi/vsCIv78vdi+3X35YsIE/b7r/lCFZf3" +
  "Kev3CPcziwj3L4viIpr7NAj7/vjqFfdRiwX3X/fGBfuRiwUOXHT3YPfF90X3nfdg9yH3uhLk95f7l/eY+KD3kRP6+Qx0FfeNi/dC" +
  "9wvB90kI+4O8BWgsNVn7BosI+zuL+wX1hPdbCPmeiwWL3QWL+Bz7gvdA+6WLCPvUi/ti+4CL++wIi/vy92L7dffliwj7ORwFEBX3" +
  "I/c/Bfci+z8F936LBYuTBfuj97IF+2eLBfui+7IFi4MFE/b3B/z2FZf3Kev3CPcziwj3L4viIpr7NAgO/GKgdvom92D3dfdtAfd1" +
  "95cD+Wr68hX7hosFi+IFi+Oxve2LCLaLrYKhhAjA914FaZdBni+LCPtUi/sv+wSL+3MIiyAF+2GLBYv7YAX3YYsFi/4mBfeXiwWL" +
  "+iYF94aLBQ6i/E73WveZ92H5TPdqfXcS5Pee+Kf3lfuU95T7k/eTE+z5APxOFffBi/dy9yCL978IE9yL+vUFE9n7k4sFi/tNBX2L" +
  "BRPsY9o29wz7WosI+5aL+2D7X4v8AwiL/AD3X/tJ95WLCPdVi93xs9wIoYsFi/tnBYv7NCFC+zWLCPs3i0bYaMoI+3A8BcP7KPc3" +
  "+wP3oYsIE+qN+SwV+0KLLvcci/diCIv3X+b3K/dEiwj3QIvo+yKL+2gIi/tqLPsU+z6LCA6HoHb6I/dx9/p3Evce95T7lPeY+F33" +
  "mRPs+CL5IxWL9zbv6fcfiwj3HIvdMYv7KgiL/TMF95mLBYv5WwWL96H7Lfcs+3qLCBP0+zOL+wVBSPsnCIv41wUT7PuUiwWLHPou" +
  "BfeYiwUO/Wagdvryd/dG97ES9wn3w/uu95gT6PceixX3mIsFi/ryBfuYiwUT8PcW9zIV3ovQy4vaCIvaRso4iwg4i0dMizwIizzP" +
  "S96LCA79ZqB2+vJ3Afce95gD9x6LFfeYiwWL+vIF+5iLBQ79ZqB2+vJ390z3pRIy96pY95hY96oT6PceixX3mIsFi/ryBfuYiwUT" +
  "9DT3OBXXi8nIi9cIi9ZNyD+LCD2LTU6LQAiLP8lO2YsI+EeLFdiLyciL1wiL1k3IPosIPotNTotACIs/yU7YiwgO+0+gdvryd/dM" +
  "96USXveqLPeYg/eqkPeY+wD3qhPq9x6LFfeYiwWL+vIF+5iLBfir/vIV95iLBYv68gX7mIsFE/X7JPc4FdiLyciL1wiL1k3IPosI" +
  "PotNTotACIs/yU7Yiwj8R4sV2IvJyIvXCIvWTcg+iwg+i01Oi0AIiz/JTtiLCPn6ixXYi8nIi9cIi9ZNyD6LCD6LTU6LQAiLP8lO" +
  "2IsIDv1moHb68nf3N/fGAfce95gD9x6LFfeYiwWL+vIF+5iLBbH3IxX3UosF+yD3xgX7kIsFDv1moHb68nf3N/fGAfce95gD9x6L" +
  "FfeYiwWL+vIF+5iLBar3IxX3UYsF91/3xgX7kIsFDv1moHb68nf3Q/e6Afce95gD9x6LFfeYiwWL+vIF+5iLBX73LxX3I/c/Bfci" +
  "+z8F936LBYuTBfuj97IF+2aLBfuj+7IFi4MFDv1m/Db3aRwFK3f3RvexEvcJ98P7r/eZE+j3HfryFYsc+2QFiy1jWiaLCGWLBYv7" +
  "aQXAiwX3iIv3I/cDi/eGCIscBJ8FE/D7FvcyFd6L0MuL2giL2kbKOIsIOItHTIs8CIs8z0veiwgOL6B2+vJ3+Bx3Afce95gD9x6L" +
  "FfeYiwWL+AwF6/IF9+38cwX3zIsF/F/5DwX4Rfh3BfvFiwX8J/xXBXiLBYv5ywX7mIsFDv1moHYcBdJ3Afce95gD+CIcBdIV+5iL" +
  "BYsc+i4F95iLBQ78JKB2HAXSdwH3HveY9xT31QP4IhwF0hX7mIsFixz6LgX3mIsF97T43hXli9LQi+UIi+VE0DGLCDGLRUaLMQiL" +
  "MdFG5YsIDvjeoHb6JvdyeXcS9x73jPuM95j4IfeS+CD3mRPO9x6LFfeYiwWL+UEFi/cp6dv3BosI9wKL2kGL+wYIi/1qBfeSiwWL" +
  "+VIFi/cR2OL3EosI9ovhTYv7HgiL/V4F95mLBYv5hgWL94z7Lvca+12LCPsxi/sgOU/7NQhb9zMs3/skiwgT1vsZi/sSQ1H7MwgT" +
  "toP3aQUTrvuIiwUOhqB2+iP3cX13Evce/wD3gAD//wiAAPeY+F33mBPM+CL5IxWL9zbv6fcfiwj3HIvdMYv7KgiL/TMF95iLBYv5" +
  "WwWL96H7LPcs+3qLCBPU+ziL+wg7SfsxCBO0iPdzBROs+4qLBYv+8gX3mIsFDoagdvoj93F9d/dW9y/7L/eL+4X3ifsu9y4S9x7/" +
  "APeAAP//CIAA95gm9yz3+fcpJ/eYE9CQ+CL5IxWL9zbv6fcfiwj3HIvdMYv7KgiL/TMF95iLBYv5WwWL96H7LPcs+3qLCBPREPs4" +
  "i/sIO0n7MQgTsRCI93MFE7CQ+4qLBYv+8gX3mIsF+AEcBQwVE8ig9wSL1+eP9y8I+ymLBRPQoIZMeW5iiwgTwpBHi0zr+w2LCBPE" +
  "UPsKi0Quh/ssCPcsiwUTwlCOvp6zs4sIE7CQxovWKvcKiwgOgHT3Z/lx92cB5Ped+LD3nAP5A3QV99qL92X3fIv37AiL9/D7Zfd7" +
  "+9qLCPvai/tk+3uL+/AIi/vs92T7fPfaiwiL92cV+0mLM/c2i/dgCIv3YuP3NfdJiwj3Sovk+zWL+2IIi/tgMvs2+0qLCA6AdPdn" +
  "+XH3Z/cq96US5PedM/eq9zH3qzX3nBPS+QN0Fffai/dl93yL9+wIi/fw+2X3e/vaiwj72ov7ZPt7i/vwCIv77Pdk+3z32osIi/dn" +
  "FftJizP3Nov3YAiL92Lj9zX3SYsI90qL5Ps1i/tiCIv7YDL7NvtKiwgT7Pdu+toV14vKyIvXCIvWTMg/iwg+i0xOi0AIiz/KTtiL" +
  "CPxIixXYi8nIi9cIi9ZNyD6LCD6LTU6LQAiLP8lO2IsIDoB092f5cfdn9zT3L/sv94v7hfeJ+y73LhLk951P9yz3+PcqUfecE+JA" +
  "+QN0Fffai/dl93yL9+wIi/fw+2X3e/vaiwj72ov7ZPt7i/vwCIv77Pdk+3z32osIi/dnFftJizP3Nov3YAiL92Lj9zX3SYsI90qL" +
  "5Ps1i/tiCIv7YDL7NvtKiwj3HfrkFRPSgPcEi9fnj/cvCPsqiwUT4oCGTHpuYYsIE8ZASItL6/sMiwgTyUD7CotELof7LAj3LIsF" +
  "E8VAjb6fs7KLCBPiQMaL1yr3CosIDoB092f5cfdnAeT3nfiw95wD+QN0Fffai/dl93yL9+wIi/cuYvcWQu0I9wv3HQUi5wX7BfsW" +
  "BTXK+wGu+xOLCPvai/tk+3uL+/AIi/spsvsU0ioI+wn7GQX1LwX3AfcRBeFK9wNm9xWLCIv3ZxVEi1KlYLYI+DP4bwWdV5ROi0oI" +
  "i/tgMvs2+0qLCPuJ91gVe76DxYvICIv3YuP3NfdJiwjQi8N0tmIIDoB092f5cfdn9xX3xgHk9534sPecA/kDdBX32ov3Zfd8i/fs" +
  "CIv38Ptl93v72osI+9qL+2T7e4v78AiL++z3ZPt899qLCIv3ZxX7SYsz9zaL92AIi/di4/c190mLCPdKi+T7NYv7YgiL+2Ay+zb7" +
  "SosILvrFFfdSiwX7H/fGBfuRiwUOgHT3Z/lx92f3FffGAeT3nfiw95wD+QN0Fffai/dl93yL9+wIi/fw+2X3e/vaiwj72ov7ZPt7" +
  "i/vwCIv77Pdk+3z32osIi/dnFftJizP3Nov3YAiL92Lj9zX3SYsI90qL5Ps1i/tiCIv7YDL7NvtKiwgo+sUV91GLBfdf98YF+5GL" +
  "BQ6AdPdn+XH3Z/ch97oB5Ped+LD3nAP5A3QV99qL92X3fIv37AiL9/D7Zfd7+9qLCPvai/tk+3uL+/AIi/vs92T7fPfaiwiL92cV" +
  "+0mLM/c2i/dgCIv3YuP3NfdJiwj3Sovk+zWL+2IIi/tgMvs2+0qLCPsk+tEV9yT3PwX3Ivs/Bfd+iwWLkwX7o/eyBftniwX7ovuy" +
  "BYuDBQ75mXT3YPtg92f3vvdF95b3Z/tg92AS5Ped+LD3pful96b4ofeRE3QA+QN0FfdDi/chzuj3Bwjp+wj3JEn3SYsI946L90L3" +
  "C8H3SQj7g7wFE7aAaCw1WfsGiwj7O4v7BfWD91sI+Z+LBYvdBYv4HPuC90D7posI+z+L+x5IL/sICC73CPsizvtDiwj72ov7ZPt7" +
  "i/vwCBN0AIv77Pdk+3z32osIE3YAi/dnFftJizP3Nov3YAiL92Lj9zX3SYsI90qL5Ps1i/tiCIv7YDL7NvtKiwgTbYD4tfhvFZj3" +
  "Kev3CPcziwj3L4viIpr7NAgOn3f3avlo92p9dxL3HveS+5L3k/uT95j4ofefE8b3Hvw2FfeYiwWL+OcFlosFszri+wj3VIsI952L" +
  "91n3Zov4AwiL+Aj7X/df+5aLCBPS+1uLOfsMZDwIeosFE7KL900FE6b7kosF+Jz+MBUTyvs+iyz3Jov3bgiL927o9yL3QIsI90SL" +
  "5Pssi/tkCBOmi/tmMPsu+0KLCA6fd/dq+Wj3an13EuT3nvii95j7k/eTE9gcBHX8NhUTuIscBgAFE7T7k4sFi/tNBXuLBRPYY9o5" +
  "9wz7W4sI+5aL+177X4v8CAiL/AP3WPtm952LCPdVi+H3CLTcCJaLBYv85wUT1PuY+PgV+0KLL/cui/dmCIv3ZOX3LPdEiwj3P4vp" +
  "+yKL+24Ii/tuK/sm+z2LCA78UaB2+hj3fXx3p3cS9x73kPuQ95gTlPceixX3mIsFi/kmBRPEi/ci9u/3JYsIuYvChKGFCBOUi/eD" +
  "BRPIco9ijm6LCPsUi/sAQmP7FQh/iwUTqIv3TwUTpPuQiwUO+xl091v5jvdWAfcL95j4IPeeA/jFdBX3rov3Wvcmi/doCIv3MSbv" +
  "+2i4CPtSswX7BqRetIvMCIvX38H3AosI9wyLy02lPQj3fLkFXvdB+yf3B/uRiwj7oIv7S/sZi/tjCIv7OPIk92ddCPdTYgXxdbxi" +
  "i0oIiz86UfsUiwj7E4s9wG33Awj7h10Fsvtf90X7BveViwgOx4v3cPhA92r4PPd0Evcq95n3QvfXYPed+zv3nBPy9yqLFfeZiwWL" +
  "+sMFi/cV6eH3HYsIE/T3H4vfL4v7CwiL+wU+J/sMiwgT+jiLBYv7agX3DYsF9zKL7jKL+xYIi/sQMTb7IIsI+y6LBYv7cAX3TYsF" +
  "96iL90/3Mov3kAiL92P7Efcn+1abCIuaBRP09x214PcLi/cyCIv3k/ty9yH7p4sI+7WL+1b7L4v7kwgO/Kt892j5YfdgAfdH95gD" +
  "+SP68hX7bIsFi/eeBfuYiwWL+54F+zOLBYv7YAX3M4sFi/0BBYv7WvcL+wL3aosIwovJksScCGL3XQVyhV2Ec4sIPItrsIvcCIv4" +
  "6wX3bIsFDod993H7Tnb68ncS9x73mPhd95n7jPeME7j4nX0VE7T3Nov3CdnO9zQIE3SN+3QFE3j3i4sFi/ryBfuZiwWL/SMFE7iL" +
  "+zYnLfseiwj7HIs45Yv3KgiL+TMF+5iLBYv9WwWL+6H3Lfss93qLCA6Hffdx+052+vJ390z3pRL3HveY+xT3qvcy96r7FfeZ+4z3" +
  "jBO5APidfRUTuID3Nov3CdnO9zQIE3iAjft0BRN5APeLiwWL+vIF+5mLBYv9IwUTuQCL+zYnLfseiwj7HIs45Yv3KgiL+TMF+5iL" +
  "BYv9WwWL+6H3Lfss93qLCBO2APsEHAUQFdiLyciL1wiL1k3IPosIPotNTotACIs/yU7Yiwj4SIsV2IvJyIvXCIvWTcg+iwg+i01O" +
  "i0AIiz/JTtiLCA6Li/dl+2T3WvordxL3HveX+GD3lxO49x78NhX3l4sFi/jMBRN4xPsF8Gfaiwjei/cAs8H3GAgTuKr7BeVP9yuL" +
  "COyLBYv3ZQVjiwVJi3Gji8kIi/nLBfuXiwWL/S4FE3iL+0ArOvsYiwj7F4sm24v3QQiL+S4F+5eLBQ6Hffdx+052+vJ39zf3xhL3" +
  "HveY+F33mfuM94wTvPidfRUTuvc2i/cJ2c73NAgTeo37dAUTfPeLiwWL+vIF+5mLBYv9IwUTvIv7Nict+x6LCPscizjli/cqCIv5" +
  "MwX7mIsFi/1bBYv7ofct+yz3eosImRwE+xX3UYsF+x/3xgX7kIsFDod993H7Tnb68nf3N/fGEvce95j4XfeZ+4z3jBO8+J19FRO6" +
  "9zaL9wnZzvc0CBN6jft0BRN894uLBYv68gX7mYsFi/0jBRO8i/s2Jy37HosI+xyLOOWL9yoIi/kzBfuYiwWL/VsFi/uh9y37LPd6" +
  "iwiSHAT7FfdRiwX3X/fGBfuRiwUOh333cftOdvryd/dD97oS9x73mPhd95n7jPeME7z4nX0VE7r3Nov3CdnO9zQIE3qN+3QFE3z3" +
  "i4sFi/ryBfuZiwWL/SMFE7yL+zYnLfseiwj7HIs45Yv3KgiL+TMF+5iLBYv9WwWL+6H3Lfss93qLCGYcBQcV9yP3PwX3Ivs/Bfd+" +
  "iwWLkwX7o/eyBftmiwX7o/uyBYuDBQ5ToHb68ncBsvr5A/hbixX3t4sF+Db68gX7qIsF+1/89AVqKHMncyYIcvFy7mruCPtg+PQF" +
  "+6qLBQ74YYv3ivt1dvrydxK3HAZfE3D4DYsV95uLBfcX+FwFqfSo9xmo9xEIqPsRp/sYqiEI9xf8XAX3m4sF9+L68gX7qIsF+wL8" +
  "SgUTsG37EWn7Imz7Owhq9zxn9yJt9xAI+wL4SgX7jIsF+wX8SgVr+xJo+yJq+zoIa/c+aPcibvcOCPsC+EoF+6aLBQ4uoHb68ncB" +
  "vfq9A72LFfetiwX3Hvd0BbfVrNKszwiuR65Et0EI9x77dAX3sIsF/Af4zAX39vi6BfusiwX7CvtSBV5AaEFpRgho0GjUX9cI+wb3" +
  "UgX7sosF9/D8tAUOVvw+92ccBTV3AbL6+wP3E/wjFa59zH7Viwj3Xov3B/LP90cI+HQcBO4F+6eLBftn/PQFaityKnIpCHXtdetr" +
  "7Aj7YPj0BfuqiwX4Ov72BXtEBXD7FDlr+wmqCGyTBQ5W/D73ZxwFNXf3TPelAfeL96v3MferA/cT/CMVrn3MftWLCPdei/cH8s/3" +
  "Rwj4dBwE7gX7p4sF+2f89AVqK3IqcikIde1162vsCPtg+PQF+6qLBfg6/vYFe0QFcPsUOWv7CaoIbJMF+Q8cBcYV14vKyIvXCIvW" +
  "TMg/iwg9i01Oi0AIiz/JTtmLCPxIixXXi8rIi9cIi9ZMyD+LCD6LTE6LQAiLP8pO2IsIDlb8PvdnHAU1d/c398YBsvr7A/cT/CMV" +
  "rn3MftWLCPdei/cH8s/3Rwj4dBwE7gX7p4sF+2f89AVqK3IqcikIde1162vsCPtg+PQF+6qLBfg6/vYFe0QFcPsUOWv7CaoIbJMF" +
  "99IcBbEV91GLBfde98YF+5CLBQ4oi/dt+UD3bQH3DvonA/cOixX6J4sFi/dtBfzNiwWLlAX4uvlcBYv3SAX+AosFi/ttBfjDiwWL" +
  "ggX81f1qBQ7koHb3zvdp+GP/ANaAAP8BHYAAdwH3I/eh+J33kgP3IxwF0hWLHPouBfehiwWL984F94aLBffsi/dR91SL95EIi/eP" +
  "+1H3VfvsjAj7howFi/exBYv+VxWL+GMF94aLBfdRi+Umi/saCIv7GTEs+1GLCA5hc/dk+Tv3RAHk95D4sfeJA/pSHAV/FWz3FQX7" +
  "l/sWBSHW+wjE+wiwCFz7KgXUas1myGII+2MjBan7FQX3t/clBfcOIuP7DLz7Bwh7iwVV1inZ+yiLCPuai/tR+3SL+8MIi/vQ92D7" +
  "cPfMiwj304v3X/d1i/f+CIv30fsl95T7X/dKCPs9HPuSFftLizX3LIv3TwiL91Lk9yr3SIsI91GL3vs9i/tGCIv7VSr7H/tDiwgO" +
  "1Yt2HAX4d6B3Evcc96L3YvcM94L3nxO8+Pj7YhX3DIsFi/dNBffUnvdN90GL94sIi/eY+233B/txwAhInAWL+DUF9xZ730WX+wQI" +
  "95eLBYX3f/tS90H7tZ0Ii/dQBfsMiwUT3Iv7UQX7qXT7W/s9i/uICIv7Zvcn+xL3jUsI23YFi/xOBfsfmyPXgPceCPubiwWW+6n3" +
  "V/s498t5CPcM93oVi/gtBfckZOlZi/sBCIv7BSw7+yN5CPsM+UEVIqsmv4v3AQiL7dfW9xaeCA5KoHYcBdJ3AeT3nfdg9woD+MKL" +
  "FfcKiwWL9z4F93Wd9zb3GLj3Ygj7h74FcyNJQyh5CIv5ZwXtestFoygI94e+BV73Xvs29xX7cp0Ii/c+BfsKiwWL+z8F+7Ru+0n7" +
  "c4v72AiL+9X3Sfty97RuCIv3bBX7HK1H9ySL90cIi/dJz/cj9xyuCA4joHb3yPc39xH3N/lvdwH4T/ecA/fJHAXSFfuriwX37P1v" +
  "BfuQiwWL+zcF99WLBYv7EQX71YsFi/s3BffViwWL+8gF95yLBYv3yAX3xosFi/c3BfvGiwWL9xEF98aLBYv3NwX7fYsF9+75bwX7" +
  "rIsF+6H9BwUOqov3dfhD90b4WPd1EveH94///xaAAP8A9oAA+FD3hxPs7osV+ayLBfdei/Dxi/dVCIvABfuHiwWLUQWLXXl4XYsI" +
  "/JSLBdiuyciI9QiD93kF+DWLBYv3RgUT9Pw7iwWF91kFhvct1fH3N4sI9w+L1UGh+xYI94mxBWT3hPtM9yv7iYsI+7mL+137V5n7" +
  "vQiT+00F+yiLBYv7RgUT7PcwiwWW+5gFkPsEUVD7BYsIiosFDvcYd/eE97v3Mfcm9y33vveFAfeF958D+tf6XxX8wYsFv/dd9xLs" +
  "9zmLCPcVi+1P0VMI7/drBfsB6PsbvPstiwj7yYv7fvtaRfvpCPsriwVS+y0F90+LBYpzinKLcQiLc4xzjHQI+xaLBVL7MQX3ZIsF" +
  "0vvn9377WPfIiwj3Kov3H7nz5ggl92kFS1kpT/sViwj7OYv7EupX91wI9/CLBdX3MQX8UosFiqKKo4ujCIuljKSMowj4k4sFDuh3" +
  "93T6z/dzAfL3ofjz96ED+Th3Fff+i/dm96yL+HgIi/h2+2j3sPv8iwj7/Yv7aPuvi/x3CIv8ePdn+6z3/osIi/d0FftYi/sA91iL" +
  "9+wIi/fs9wH3W/dXiwj3Vov3Aftai/vtCIv77PsB+1j7VosIDvwcoHYcBOT3ggH4WPedA/lhHAXSFfu8iwX72/t+BYv7kgX38PeO" +
  "BZWLBYsc+xwF952LBQ6di/dz+sH3bgH3EveT+IH3lQP3GosV+o+LBYv3cwX9HYsFi5YF95f3nAX3t/et2Pcai/c5CIv3jfte90v7" +
  "v4sI+7uL+2X7TIv7rgj3k4sFi/ct6+r3KosI9yGL9TSL+yAIi/sSPTH7JfsoCPyZ/JEFDrh393T4Wvdi+ED3bhL6CveY+3H3pxPo" +
  "+R93FffSi/d790qL948Ii/dO+wf3G/tkqAiLlwUT8Pc1r/cA9wuL9zwIi/d2+1X3Tvu9iwj7tYv7dPtBhvuMCPeViwWP9xL3Cdj3" +
  "HosI9yCL5zeL+xIIi/sXIDT7L4sI+xiLBYv7YgX3GIsFE+j3UYv3BCyL+xwIi/sZ+wYx+zSLCPsri/sJ2YT3Dgj7oYsFkvuP93T7" +
  "QffNiwgO9aB296n3cPlF98SLdxL296X4SPeU+4/3jxPa9vepFRPc+VmLBYv7qQUT2veUiwWL96kF91SLBYv3cAX7VIsFi/p1Bfvg" +
  "iwX9Df58BflekhX8TYsFi5cFE+r4Qfk5BZeLBQ6pd/dt+Nb3Y/ew93QB+jH3mAP5H3cV986L93D3aov3uwiL97L7XPdj+6KLCPsM" +
  "i/sAXFNKCIOLBbb4IAX5FYsFi/d0Bf3ziwU+/ZQF94ZkBb3C6bDmiwj3N4v3CvsOi/s+CIv7PPsG+wr7NIsI+xuL+wLgg/cOCPuX" +
  "iwWS+4r3avtG97eLCA6/d/dt+NT3YffB93sS8veY+5j3tvi/95cT9PkzdxX31Yv3a/dvi/e5CIv3r/td91/7mYsI+zSL+yA+RPsV" +
  "CICLBYv30PcI91P3ZIsI9xWL4j+n+wYI95qLBWv3hvtY90f7qosI+/mL+3f7v4v8kQiL/Lb3sPtE97CLCIr3bRUT7Pszi/sK9xiL" +
  "9zEIi/cv9w73GPcyiwj3M4v3CPsRi/s1CBP0i/s3+wz7E/syiwgOPaB2HATy93QS3vqK+6r3qhPg902LFfeqiwUT0PkOHATsBYv3" +
  "egX+iosFi/t0Bfl0iwWLgQUOwHf3Yvhx9174R/dmEvL3pvtw95n4bveZ+3H3qBPy+SN3FffWi/d790WL94YIi/dO+x73MPtBqQiL" +
  "lAUT7PcrrfT3HIv3NQiL93n7aPc++7KLCPu0i/tm+z6L+3kIi/s18vsc9y5pCIuCBRPy+0Vt+xr7MIv7TgiL+4b3ePtF99iLCIv3" +
  "YhX7PYv7AemL9x4Ii/cj9wnx9zWLCPczi/cKJYv7IwiL+x/7Ai77O4sIE+yL+TsV+x+LKeWL9xYIi/cV6uH3IosI9yCL7DWL+xUI" +
  "i/sWJzH7HYsIDr9293v3w/dh+NP3bhLy95j4wPe0+5f3lxP0+QV2Fff4i/d297+L+JMIi/i2+6/3QvuujQj714/7bPtzi/u6CIv7" +
  "rfdd+2D3mosI9zWL9x/a0/cTCJWLBYv70vsJ+1P7YosI+xeLNNlx9wcI+5yLBav7iPdY+0j3rIsIE/iX+XcV+zKL+wj3EYv3NQiL" +
  "9zb3DPcT9zKLCPc0i/cK+xmL+y0Ii/sw+w/7GfsziwgO7nb3afs/dhwFDvdpEuT3lfsW9333zPdztvd1E7b413YV9xeL9ye09OQI" +
  "E27q+wEF97CLBftu95MF0+vE9ySL92EI+3WLBYspdDNkQQj7p/fVBevRBfcM4tn3Aov3HQiL91D7JPcu+32LCPuAi/sv+zCL+2QI" +
  "i/sczSDi+wAIE7b7OvsJ+wYli/tJCIv7e/dO+0r3xIsI94X3uRVDWDduOIsI+yCLLNyL9xEIi961x+vRCKSdBbr3txUTrkrcYc2L" +
  "1QiL5svJ7IsI6ovDUIs9CIs7UFJQYggO/Ox698/7unYcBeN3Evc699r7vP8BCIAAE2j3YfhuFfeKiwWe+owF+6+LBRNw9yIc+h0V" +
  "6YvQzYvmCBOwi+hGzC2LCCyLR0qLLggTcIswz0nqiwgO/Oz5z/fPi3cS9zr32v/+2YAA95wTUPdQ/AEV96+LBXj6jAX7iYsFE6D3" +
  "DvdEFemL0MyL6AiL5kbNLYsILItHSYswCIsuz0rqiwgO+yV698/7unYcBSH3ahL37ffb+7D3g/cN954TbPgY+FsV94OLBYueBYv3" +
  "L77A9wzUCPca2933AYv3OwiL94j7Uvcv+6qLCPuRi/tj+yCF+6gI95OLBZL3HO7N84sI9wWL5UGL+wcIiyNGRTJUCPsUPEFMi/ua" +
  "CBN09w38fxXpi9DNi+YIE7SL6EbMLYsILItGSosuCBN0izDQSeqLCA77Jfwc92r6evfPi3cS7fef1/fb+673gxO0+Wn5KxX7g4sF" +
  "i3gFi/svWFb7DEII+xo7OPsBi/s7CIv7iPdT+y/3qosI95GL92P3IJH3qAj7k4sFg/scKEkkiwj7BYsx1Yv3BwiL89DR5MII9xTa" +
  "1cqL95oIE7j7Dfh/FS2LRkmLMAgT2Isu0Erpiwjqi9DMi+gIE7iL5kbNLIsIDvyC+6scB0QB9073nAP3TvjzFYv7veP7xvc++68I" +
  "94eLBfs6+ARE95OL95sIi/e95fgB9yf3zAj7h4sF+yv7hyD8Jov73QgO/IL7qxwHRAH3zvecA9j7qxX3h4sF9zz3rOX3xov3wAiL" +
  "99wg+Cf7K/eHCPuHiwX3J/vM5fwBi/u9CIv7lkf7kvs9/AoIDvyC+6v3XxwFrvdfEvdY94/7j/hfE+D3WPurFRPQ+F+LBYv3XwUT" +
  "4PtkiwWLHAWuBRPQ92SLBYv3XwUT4PxfiwUO/IL7q/dfHAWu918S9wH4XvuO944T4PcB+6sVE9D4XosFixwHRAUT4PxeiwWL+18F" +
  "E9D3ZIsFixz6UgUT4PtkiwUO+9v7q/dc+PX3hhL3IfeBe/eFE9D5yvurFYv3XAX7P4tb0Yv3LAiL94MFi/cEZPH7TrcIE+CLoQUT" +
  "0PdOtrLwi/cECIv3hQWL9yy70Pc/igiL914F+7eL+z0/i/vZCIv7VgWL+yNZS/sjhAgT4G+LBYv7hgWniwUT0PcjhL1Ki/skCIv7" +
  "VAWL+9r3PUD3t4sIDvvb+6v3XPj294T49PdeEvfc94R794IT8PcB+6sV97aL9z3Wi/faCIv3VAWL9yzDy/c6jAgT6Iv3hAWHiwUT" +
  "8Ps2jFPKi/crCIv3VgWL99n7Pdf7tosIi/teBfdAi7pGi/srCIv7hQWL+wOyJfdNYAgT6It1BRPw+01fZCWL+wQIi/uDBYv7LFxF" +
  "+0CLCA75qPw19173h/dG+0X3Vfjm90f7R/de94v3XBLy93X3fPdc+IP3WftS91L3qPdrE6+g+rT8NRX3UIv3U7vtuQhI900FQG37" +
  "L1z7NosI/HuL+5f3mov4bgiL+Gb3lveq+GiLCPhYi/dy+6yL/AYIE9egi/uuY/sT+xmLCEWLaryL0QiL+TIFE7dg+1KLBYsrBYCL" +
  "BROvoGXMLMH7FosI+5CL+0T7X4v7sgiL+7n3Kvtj96OLCPcvi/DSr+oIk4sFE8+gnvsK9xda9w6LCPfBi+T3rov30QiL+GP73/gL" +
  "/MyLCPzui/vn/AmL/NEIE6+gi/zo9+776PjziwhV+RMV+z2LQvcgi/dBCIv3NeX3DPcwiwj3NoviQYv7ZAiL+2I8IftCiwgO/IL7" +
  "TRwHRAH3TvecA/dO+VEVi/u94/vG9z77rwj3h4sF+zr4BET3k4v3mwiL973l+AH3J/fMCPuHiwX7K/uHIPwmi/vdCA78gvtNHAdE" +
  "AffO95wD2PtNFfeHiwX3PPes5ffGi/fACIv33CD4J/sr94cI+4eLBfcn+8zl/AGL+70Ii/uWR/uS+z38CggO/IL7TfdfHAWu918S" +
  "91j3j/uP+F8T4PdY+00VE9D4X4sFi/dfBRPg+2SLBYscBa4FE9D3ZIsFi/dfBRPg/F+LBQ78gvtN918cBa73XxL3Afhe+473jhPg" +
  "9wH7TRUT0PheiwWLHAdEBRPg/F6LBYv7XwUT0PdkiwWLHPpSBRPg+2SLBQ772/tN91z49feGEvch94F794UT0PnK+00Vi/dcBfs/" +
  "i1vRi/csCIv3gwWL9wRk8ftOtwgT4IuhBRPQ9062svCL9wQIi/eFBYv3LLvQ9z+KCIv3XgX7t4v7PT+L+9kIi/tWBYv7I1lL+yOE" +
  "CBPgb4sFi/uGBaeLBRPQ9yOEvUqL+yQIi/tUBYv72vc9QPe3iwgO+9v7Tfdc+Pb3hPj0914S99z3hHv3ghPw9wH7TRX3tov3PdaL" +
  "99oIi/dUBYv3LMPL9zqMCBPoi/eEBYeLBRPw+zaMU8qL9ysIi/dWBYv32fs91/u2iwiL+14F90CLukaL+ysIi/uFBYv7A7Il901g" +
  "CBPoi3UFE/D7TV9kJYv7BAiL+4MFi/ssXEX7QIsIDvmo+1n3XveH90b7RPdV+Ob3RvtG9137C3f4F/dcEvL3dfd891z4g/dZ+1L3" +
  "Uveo92sTp9D6tPtZFfdQi/dTu+25CEj3TQVAbfsvXPs2iwj8e4v7l/ebi/huCIv4ZveW96r4aIsI+FiL93L7rIv8BwgT09CL+65j" +
  "+xP7GYsIRYtqvYvRCIv5MQUTs7D7UosFE6ewiysFgIsFE6vQZc0swPsWiwj7kIv7RPtfi/uyCIv7ufcq+2L3o4sI9y+L8NKv6giT" +
  "iwUTx9Ce+wv3F1r3DosI98GL5Peui/fSCIv4Yvvf+Az8zIsI/O6L++f8Cov80QgTp9CL/Oj37vvo+POLCFX5FBX7PYtC9x+L90EI" +
  "E6vQi/c15fcN9zCLCPc2i+JAi/tjCBOn0Iv7Yjwh+0KLCA7HoHb4Ffde98/3X/gVdwGlHATxA/lNixX3XosFy/gVBfdliwWt914F" +
  "+2aLBb73zwX3Z4sFrPdfBftmiwXK+BUF+16LBUz8FQX71osFyvgVBfteiwVM/BUF+2SLBWn7XwX3ZYsFV/vPBftmiwVp+14F92eL" +
  "BUz8FQX3XosFyvgVBffViwX7tPdeFb/3zwX31YsFWPvPBQ73qHf3R/oW90UB9zT3RPns90gD+ZF3Ffcii/cWvPPfCPcZ+xoF9xr3" +
  "HAX7IPcfBczusvcOi/cZCIv3H2H3EkPxCPcq9yoF+xr3HAX7J/spBSbY+xG4+xyLCPsai/sQXydACPsm9yYF+xf7HAX3JPsmBUMk" +
  "YfsTi/shCIv7GrL7D80mCPsb+xsF9xf7HAX3GPcXBfI59xVb9yCLCIv3RxX7g4v7Uvdci/eNCIv3kPdS91n3g4sI94GL91L7WYv7" +
  "kAiL+437Uvtc+4GLCA78dvt0HAb4Aa35WAP5ehwGGBX7eIsF/HQc+QgF93iLBQ78n/x0HAmSAfeK94YD+HwcB7IV+4aLBYsc9m4F" +
  "94aLBQ789xwF0ncB92L3fwP3YvgvFYv9RwX3f4sFi/lHBYv6yxX7f4sFi/1DBfd/iwUO/Hb7dBwG+AGt+VgD+Jb7dBX3eIsF/HQc" +
  "BvgF+3iLBQ77xfiV92sB9yH5MgP5v/lsFf0yiwWL+2sF+TKLBQ77fviV92sBi/qUA/qU+WwV/pSLBYv7awX6lIsFDvmq+JX3awGL" +
  "HAgAAxwIAPlsFRz4AIsFi/trBRwIAIsFDvt396b5FAH3WPkUA/iY96YV90WL9yP3I4v3RQiL90X7I/cj+0WLCPtFi/sj+yOL+0UI" +
  "i/tF9yP7I/dFiwgO+8X5EPdrAfch+TID+b/55xX9MosFi/trBfkyiwUO+375EPdrAYv6lAP6lPnnFf6UiwWL+2sF+pSLBQ75qvkQ" +
  "92sBixwIAAMcCAD55xUc+ACLBYv7awUcCACLBQ77d/g9+RQB91j5FAP4mPg9FfdFi/cj9yOL90UIi/dF+yP3I/tFiwj7RYv7I/sj" +
  "i/tFCIv7Rfcj+yP3RYsIDv0kHAXSdwH3OPf4A/c4+gsV96CLBeP47wX7SosFDv0kHAXSdwH3OPf4A/c4+gsV90qLBfdC+O8F+6CL" +
  "BQ784xwF0ncB/wDagAD3egP3fPoLFfdfiwWm+O8F+5WLBQ77TxwF0ncB/wDagAD3evdC93oD+RD6CxX3X4sFpvjvBfuViwX8Dfzv" +
  "FfdfiwWm+O8F+5WLBQ77cBwF0ncB9zj5rAP3OPoLFfegiwXj+O8F+0qLBfeZ/O8V96GLBeP47wX7SosFDvt7HAXSdwH3OPmhA/jg" +
  "+gsV90qLBfdD+O8F+6GLBfyU/O8V90qLBfdC+O8F+6CLBQ77p/wT+O8B9wz5ogP3DPwTFfdKiwX3Q/jvBfuhiwX35fzvFfdKiwX3" +
  "Q/jvBfuhiwUO/VD8EvjuAfcM9/kD9wz8EhX3SosF90P47gX7oYsFDv0kHAXSdwHd9/gD+Er6CxUz+O8F+6CLBfdD/O8FDvzx/BP4" +
  "7wH3Dvf5A/cO/BMV90qLBfdD+O8F+6GLBQ788Xr30/u+dhL3OvfVE2D32noV5YvS0YvlCBOgi+RE0TGLCDGLRUWLMggTYIsx0UXl" +
  "iwgO+VB699MB9zr31fff99b33/fVAxRw99p6FeWL0tGL5QiL5ETRMYsIMYtFRYsyCIsx0UXliwgcBRqLFeWL0dGL5QiL5EXRMYsI" +
  "MItFRYsyCIsx0UXmiwj9IYsV5YvS0YvlCIvkRNExiwgxi0RFizIIizHSReWLCA788Xr30/u+dhL3OvfVE2D32noV5YvS0YvlCBOg" +
  "i+RE0TGLCDGLRUWLMggTYIsx0UXliwiL+ZAV5YvS0YvlCIvlRNAxiwgxi0VGizEIizHRReWLCA788fpb99MS9zr31RPA99r6WxXl" +
  "i9LRi+UIi+RE0TGLCDGLRUWLMgiLMdFF5YsIi/2QFeWL0tGL5AiL5UTRMYsIMYtFRYsxCIsy0UXliwgO/Nz8ExwFqQH3T/fVA/cO" +
  "/BMV90qLBfdD+O8F+6GLBfce+KMV5YvR0YvlCIvlRdAxiwgxi0RGizEIizHSReWLCA788fi399MB9zr31QP32vi3FeWL0tGL5QiL" +
  "5UTQMYsIMYtFRosxCIsx0UXliwgOtPck+kQB6Pr9A/iC9yQV962LBfwe+GwF+B74bAX7rYsF/CX8bAX55fxsFfesiwX8HvhsBfge" +
  "+GwF+6yLBfwl/GwFDrT3JPpEAdf6/gP4oPckFfetiwX4JfhsBfwl+GwF+62LBfge/GwF/d78bBX3rYsF+CX4bAX8JfhsBfutiwX4" +
  "HvxsBQ73DKb6/BL3Pfe7E8D3Pfh8Ffp2/GEFi/eUBf1P98EFi5gF+U/3wAWL95YF/nb8YQUO9wym+vwS+ij3uRPAHAS5+HwVi/di" +
  "Bf51+GEFi/uWBflQ+8AFi34F/VD7wQWL+5QFDvcM94v3dPeF93IB92P6WQP3Y/eLFfpZiwWL93QF/lmLBYv3hRX6WYsFi/dyBf5Z" +
  "iwUO9wz4efdpAfjU93YD+NTjFfd2iwWL+CEF+BqLBYv3aQX8GosFi/ggBft2iwWL/CAF/BmLBYv7aQX4GYsFDvcM3vqMAfdM+ooD" +
  "+qDeFfc29zYF++z37QX37PfsBfs29zkF++377gX77PfuBfs3+zkF9+z77AX77PvtBfc3+zYF9+z37AUO9wyw99H3FPdu9xT30QH4" +
  "pvfRAxTgHASf+VAV/m+LBYv7bgX6b4sF/IL37hXiitLSi+QIi+JE0jSLCDKLRUSLNAiLMtJE44wIi/2rFeKM0tGL5AiL4UTSNIsI" +
  "M4tERIs1CIsy0kXjiggO9wzI9234Evdo96F3AfjV93UD91T5KBX4FYsFi/ugBfd1iwWL96AF+BSLBYv3aAX8FIsFi/ehBft1iwWL" +
  "+6EF/BWLBYv9vxX6dosFi/dtBf52iwUO9wz4EfdxffdyEvc192b5EfdmE3D3Nfg0FfdmiwWI9w/BvNKLCL2Lp3XNUggTsPAz12Pt" +
  "iwj3Qov3HvcUhfedCPtmiwWM+whZU0GLCFiLa6VNwAgTcCDqQq0tiwj7Rov7GvsUkvueCA73DPdK+vsS9z33uxPA9z35FhX6dvxg" +
  "BYv3lAX9T/fABYuYBflP98EFi/eVBf52/GAFDvcM90r6+xL6KPe5E8AcBLn5FhWL92MF/nX4YAWL+5UF+VD7wQWLfgX9UPvABYv7" +
  "lAUO9wz4Jvd094T3cwH3Y/pZA/dj+CYV+lmLBYv3dAX+WYsFi/eEFfpZiwWL93MF/lmLBQ73DPkL92oB+NT3dgP41Pd+Ffd2iwWL" +
  "+CEF+BqLBYv3agX8GosFi/ggBft2iwWL/CAF/BmLBYv7agX4GYsFDvcM94L6iwH3TPqKA/qg94IV9zb3NgX77PftBffs9+wF+zb3" +
  "OAX77fvtBfvs9+0F+zf7OAX37PvsBfvs++0F9zf7NgX37PfsBQ73DPdU99H3FPdt9xX30QH4pvfRAxwEn/nqFf5viwWL+20F+m+L" +
  "BfyC9+4V4orS0ovkCIviRNI0iwgyi0VEizQIizLSROOMCIv9qxXijNLRi+QIi+FE0jSLCDOLRESLNQiLMtJF44oIDvcM92L3bfgS" +
  "92gB+NX3dQP3VPm5FfgViwWL+6AF93WLBYv3oAX4FIsFi/doBfwUiwWL96EF+3WLBYv7oQX8FYsFi/2/Ffp2iwWL920F/naLBQ73" +
  "DPin93F993IS9zX3ZvkR92YTcPc1+MsV92aLBYj3D8G70osIvYundc1SCBOw8DPXY+2LCPdCi/ce9xSF950I+2aLBYz7CFlTQYsI" +
  "WItrpU3ACBNwIOpCrS2LCPtGi/sa+xSS+50IDvcM+MD3agH5//d1A/n/97sV93WLBYv4bwX+BosFi/tqBfkliwUO+737ZfdlAYv6" +
  "VQP6VYsV/lWLBYv7ZQX6VYsFDvukHATu91EB1PncA9T5whX3aosF91z4VAWXiwX3XfxUBfdpiwX7xfkRBft6iwUO+y0cBdJ3Af8B" +
  "2IAA/wCfgAAD+GT5IBX3RIsFe/e7BfeM+zcF4/cuBfuc9xgF95z3GAUz9zAF+4z7NwWb97sF+0SLBZz7uwX7i/c3BTL7MAX3nfsY" +
  "Bfud+xgF5PsuBfeL9zcFDvH3gfqMAf8CR4AA91YD+NT3gRX3ZYsFfPgBBfe/+1wF8vdJBfvb9zYF99v3OQUi90kF+737XwWa+AEF" +
  "+2WLBZr8AQX7vvdfBSH7SQX33Ps5Bfvc+zYF8/tJBffA910FDvb37vcp9/Ts9zbr9zP3KQHv9yn3dPcZ90D3IfdY9ykD+T737hX3" +
  "1ov3mPeZi/fVCIv31fuY95n71osI+9WL+5n7mYv71QiL+9X3mfuZ99WLCIv3KRX7g4v7VvdWi/eDCIv3g/dW91b3g4sI94OL91b7" +
  "Vov7gwiL+4T7VftV+4SLCPtl9z8V9xmLBYv3SQXuiwXi+0kF9yaLBSH3ZAW9qLC/i9QIi/cGMccyiwj7n4sF9xn7lhWL9zYF64sF" +
  "rou0dotSCItTZG9liwgO+Pp092z3GfdU+Fr3U/ca92wB9zz3bPcg91P5mfdsA/o8dBX4PIv37Pfsi/g8CIv4PPvs9+z8PIsI/DyL" +
  "++z77Iv8PAiL/Dz37Pvs+DyLCIv3bBX7xYv7i/eLi/fFCIv3xfeL94v3xYsI98WL94v7i4v7xQiL+8X7i/uL+8WLCPww+LsVi/t6" +
  "90/7UPd8iwj3Xov3NPcko/dSCPtciwV6N0FRLIsI+xGLJPGL9xEIi/cS8vD3EYsI6ovfUJw3CPdciwVy91L7Pfck+16LCPt8i/tP" +
  "+0+L+3wIDvvU+bb3Tffc904B9wz3Tvfc90wD+Gr5thX3VIv3MPcwi/dUCIv3Vvsw9zH7VIsI+1WL+zH7MYv7VgiL+1T3Mfsw91WL" +
  "CIv3TRUwi0LUi+UIi+bU1eaLCOWL1UGLMAiLMUFCMYsIDvu3+Uj3JfsY9xj3WvcI90f3KBL3L/dI+zf3RPeY90UTsvj7+ZsVE3aQ" +
  "cpF0knUI90eLBXXJhseLyAiL984Fi/dL+wro+0aLCPtUi/sRKIv7Ggj3RHwFi8y/ruSLCNyLsVyLOgiLWAUjiwUTuvt+i/sHOIv7" +
  "KAiL+x3nMPc1iwgTsu6LzrG0uAiE95gVi/sbBWdpS25UiwgTujqLZqyLwgiLxcC/9wiLCA77uflH9yf4gPcoAfcW90X38/dFA/cW" +
  "+qgVivth9xv7KPdxiwj3bYv3Gfcni/diCIvYBYv3ZPsa9yn7b4sI+2uL+x77KIz7ZQj3RYsVi/cIxuj3CIsI9wqLxDCM+woIiz4F" +
  "i/sLUjT7CIsI+wuLUOOL9woIDm6gdhwE//dnAeT43vdI93QD+euLFfd0iwWLHAXSBfx9iwX72Iv7Rftdi/ufCIv7o/dF+1v32IsI" +
  "4IsFi/lrBfdIiwUOQPvB93McBVb3chL3BPdw+0X3gPtf93/35PeBE8z6b/r7FYr3c/sz9zT7h4sI+3yL+zj7Jov7WwiLIbk5z0gI" +
  "i4cFE+Qzcis4hfsJCH/7UfcgLexaCPes+yAFx2vcXow0CIo2N2Y1iggT1PsLiD3Ji/cACPuAiwWL+4P3Rvsr95GLCPd3i/dL9w2L" +
  "93UIi/Vj3z7PCI2NBduj79qW9wQInfdi+znqPrEI+6v3IgUTzE2pN8WL1wiL0sy/64sI9wSLwkaMLwju/PQVhjo3VlenCPuQ9xEF" +
  "E+Q9sFS+ktAIkuDYub9xCPeX+xUFE8zbZbtWh04IDvznHAYC90YB9+D3agP4thwGtBX7e4sF+2T7EAWL+0kF92z3EwWUiwWL/RgF" +
  "92qLBQ773foS9z34ifc2AfH3X/e292YD9wf6EhX5XIsFi/c9BfwziwWLkgX01gX3lPcrq+aL5wiL9yf7He/7cIsI+2GL+yEni/s2" +
  "CPdfiwWLy8Sv4YsI3ovLZItJCItXYmczSQj78/uYBQ77yfoI9z/7P/eP9wP3FvdM9zoS+AH3mHz3ZPtT93gTdPhs+ggVE3L3c4v3" +
  "NO+L9yYIE3iL8T7N+y2bCIuSBRN09waX2sqL5AiL9x77H/L7YIsI+1qL+zInivsoCPdgiwWNvMys34sI3ovBaItWCItSTWQ0iwgT" +
  "eCuLBYv7FgXriwUTsvCLzGSLUQiLU0xlMIsIE3Qzi0isiboI+26LBY37Kvc/JvddiwgO+J+L9y74pvco+Ij3MhLa+BX7UvdS+RT3" +
  "Sfs895r3EfdME+v3YYsV91aLBfqUHAXSBftWiwX7BBz6LhX424sFi/cuBfvViwWLlQXV3AX3YPdcqteL1giL9xr7BvH7SYsIE+37" +
  "O4v7Di6L+ysI90mLBYvItq7JiwjIi8Bni0sIi1JrX0VFCBPr+7H7rgX9IRwFTxX7cIsFE/P7OfsRBYv7QwUT6/dO9yIFlIsFi/0t" +
  "BfdSiwUO+FCL96L7Lvcu9+H3cPiR9zIS2vgV+1L3UviQ91L3UvdI+0P3QxN3APpg9wgV+BCLBRO1AIv7CAUTtID3SIsFE3SAi/cI" +
  "Be2LBRO2gIv3LgUpiwWL+L0F+4GLBfvX/MIF/ZP7nRX3VosF+pQcBdIF+1aLBf2RixX7cIsFE7iA+zn7EQWL+0MFE7aA9073IgWU" +
  "iwWL/S0F91KLBfoR/CEV+1eLBYuWBfdM99YFlosFDvjsi/ei+y73Lvfh93D7Ofcz+zP3Zvco9yD3UvctgncS9773gWj3TPs691z4" +
  "LfdT91H3SPtC90ITZhj6+/cIFfgQiwUTpgiL+wgFE6YE90iLBRNmBIv3CAXtiwUTpRSL9y4FKYsFi/i9BfuAiwX72PzCBf2T+50V" +
  "91eLBfqUHAXSBftXiwUTliT+cP3UFfdPi/cb8Iv3HwgTpoSL9FDO+xCaCIuVBROmROWaxsyL5giL9w8i9wL7Q4sI+zaL+x4xhvsa" +
  "CPdJiwWOt8imxYsIxouyaItXCItPWmBIiwgTpoQ1iwWL+yAF4YsFE5Yk44u5XotPCItTWGVGiwgTjgRPi1OhhagI+1WLBROWJJH7" +
  "GfcjPvc4iwgTphT68fwYFftXiwWLlgX3TPfWBZaLBQ75s3D3OvsKdvii9zn09zr4F/c5c3cS91z3U/eL91L4JPdS94z3UhO7wBwG" +
  "B3AV91+L9wL3Jov3QgiL2QWL90Eg9yf7YosI+12L+wb7Jov7QgiLPQWL+0H3Avsn92GLCBN7wP6Y+csV91+L9wL3Jov3QgiL2QWL" +
  "90Eg9yf7YosI+12L+wb7Jov7QgiLPQWL+0H3Avsn92GLCBN3wCb9sBX3V4sF+pQcBdIF+1eLBRO7wPQc+rkVLotr14vZCIvZBYvX" +
  "rNrniwjri6Y9iz4Iiz0Fiz1tPy6LCBN7wP6Y+csVLots14vZCIvZBYvXq9rniwjri6Y9iz4Iiz0Fiz1tPy6LCA78rxwE7ffGAfc9" +
  "+BsD9z0cBO0V91GLBfde98YF+5CLBQ78rxwE7ffGAfcx+BwD9/scBO0V91KLBfsf98YF+5GLBQ6GHAUC96UB96L3qvcx96sD+C0c" +
  "BQIV2IvJyIvXCIvWTcg+iwg+i01Oi0AIiz/JTtiLCPhIixXXi8rIi9cIi9ZMyD+LCD6LTE6LQAiLP8pO2IsIDvvhHAUz90MB90X4" +
  "zwP5gBwF4hX8z4sFi/tDBfjPiwUO/Nb8NvcG9xLmMPdzEvg99y0T0Pdl/DYV9xmLBfc5i9K+i/cNCIv2SMH7E4kIE7CP4gWLuAX7" +
  "AYsFE9Bp+3MF44sFzoukeotdCItecnlIiwj7EIsFDv16Dv16DvlM+LT3awH3XhwF2AP6G1oV9yj3KAX7dfd1BT3Y+xDuKtQI1X3l" +
  "fNSLCPo6iwWL92sF/jqLBUKLMX1BfQjr0/cO69zbCPd293YF+yn3KAX9Uf1RBQ4cBdD4tPdrAfdeHAjwA/obWhX3KPcoBft193UF" +
  "Pdj7EO4q1AjVfeV81IsIHAa+iwWL92sFHPlCiwVCizF9QX0I69P3Duvc2wj3dfd2Bfso9ycF/VH9UAUOHBCK+LT3awH3XhwTqgP6" +
  "H1YV9yj3KQX8VfhUBRwSFosFi/drBRzt6osF+FX4VQX7KPcoBf1V/VQFDhwF0Pf692b3OvdmAfdeHAjwA/ofVhX3KPcnBfuc95wF" +
  "HAajiwWL92YFHPiMiwU33wXd3QUcB3aLBYv3ZgUc+VyLBfed95wF+yj3KAX9Vf1UBQ75TPi092sB95QcBdgD+q9aFflR+VEF/VH5" +
  "UQX7KfsoBfd2+3YF3Dv3DivrQwhBmTGZQosI/jqLBYv7awX6OosF1IvlmtWZCCpC+xAoPT4I+3X7dQUOHAXQ+LT3awH3lBwI8AMc" +
  "BzNaFflR+VEF/VH5UAX7KPsnBfd1+3YF3Dv3DivrQwhBmTGZQosIHPlCiwWL+2sFHAa+iwXUi+Wa1ZkIKkL7ECg9Pgj7dft1BQ4c" +
  "EIr4tPdrAfeUHBOqAxwR6lYV+VT5VQX9VPlUBfsp+ygF+Fb8VQUc7emLBYv7awUcEheLBfxW/FQFDvlM9/r3Zvc692YB95QcBdgD" +
  "+q1WFflT+VUF/VP5VAX7KPsoBfec+5wF/iGLBYv7ZgX684sF3TkFNzcF/vGLBYv7ZgX6IIsF+5v7nAUOHAXQ9/r3Zvc692YB95Qc" +
  "CPADHAcwVhX5VPlVBf1U+VQF+yn7KAX3nfucBRz5XIsFi/tmBRwHdosF3TkFNzcFHPiMiwWL+2YFHAajiwX7nPucBQ4cBdCQdvjE" +
  "92sB914cCSYD+ft7Ffco9ygF+1X3VAU92PsQ7irUCNV95XzUiwgcBMKLBdSL5ZrVmQgqQvsQKD0+CPtV+1QF9yj7KAX5MfkwBf0x" +
  "+TAF+yj7KAX3VftVBdw79w4r60MIQZkxmUKLCBz7PosFQosxfUF9COvT9w7r3NsI91X3VQX7KPcoBf0x/TAFDhwJFpB2+MT3awH3" +
  "XhwMbAP5+3sV9yj3KAX7VfdUBT3Y+xDuKtQI1X3lfNSLCBwICIsF1IvlmtWZCCpC+xAoPT4I+1X7VAX3KPsoBfkx+TAF/TH5MAX7" +
  "KPsoBfdV+1UF3Dv3DivrQwhBmTGZQosIHPf4iwVCizF9QX0I69P3Duvc2wj3VfdVBfso9ygF/TH9MAUOHAXQ9/r3Zvc692YB914c" +
  "CSYDHAcwVhX5VPlVBf1U+VQF+yn7KAX3nfucBRz7cosF9533nAX7KPcoBf1V/VQF+VX9VQX3KPcnBfuc95wFHASMiwX7nPucBf7p" +
  "+G4VN98F3d0FHAYyiwXdOQU3NwUOHAkW9/r3Zvc692YB914cDGwDHAp1VhX5VflVBf1V+VQF+yj7KAX3nfucBRz4LIsF9533nAX7" +
  "KPcoBf1V/VQF+VX9VQX3KPcnBfuc95wFHAfSiwX7nPucBRz4ZfhuFTffBd3dBRwJeIsF3TkFNzcFDvlM+RL3agH3XhwF2AP6G7cV" +
  "9yj3KQX7dfd1BT3Y+xDtKtQI1X3lfdSLCPo6iwWL92oF/jqLBUKLMX1BfQjr0/cO69zcCPd293UF+yn3KAX9Uf1RBQ4cBdD5Evdq" +
  "AfdeHAjwA/obtxX3KPcpBft193UFPdj7EO0q1AjVfeV91IsIHAa+iwWL92oFHPlCiwVCizF9QX0I69P3Duvc3Aj3dfd1Bfso9ygF" +
  "/VH9UQUOHBCK+RL3agH3XhwTqgP6H7QV9yj3KAX8VfhVBRwSFosFi/dqBRzt6osF+FX4VgX7KPcnBf1V/VQFDhwF0PhX92b3Ovdm" +
  "AfdeHAjwA/oftBX3KPcnBfuc95sFHAajiwWL92YFHPiMiwU33wXd3QUcB3aLBYv3ZgUc+VyLBfed950F+yj3JwX9Vf1UBQ75TPkS" +
  "92oB95QcBdgD+q+3FflR+VEF/VH5UQX7KfsoBfd2+3UF3Dr3DivrQwhBmTGZQosI/jqLBYv7agX6OosF1IvlmdWZCCpC+xApPT4I" +
  "+3X7dQUOHAXQ+RL3agH3lBwI8AMcBzO3FflR+VEF/VH5UQX7KPsoBfd1+3UF3Dr3DivrQwhBmTGZQosIHPlCiwWL+2oFHAa+iwXU" +
  "i+WZ1ZkIKkL7ECk9Pgj7dft1BQ4cEIr5EvdqAfeUHBOqAxwR6rQV+VT5VAX9VPlUBfsp+ycF+Fb8VgUc7emLBYv7agUcEheLBfxW" +
  "/FUFDvlM+Ff3Zvc692YB95QcBdgD+q20FflT+VQF/VP5VAX7KPsnBfec+50F/iGLBYv7ZgX684sF3TkFNzcF/vGLBYv7ZgX6IIsF" +
  "+5v7mwUOHAXQ+Ff3Zvc692YB95QcCPADHAcwtBX5VPlUBf1U+VQF+yn7JwX3nfudBRz5XIsFi/tmBRwHdosF3TkFNzcFHPiMiwWL" +
  "+2YFHAajiwX7nPubBQ4cBdD5EfdrAfdeHAkmA/n72BX3KPcoBftV91QFPdj7EO4q1AjVfeV81IsIHATCiwXUi+Wa1ZkIKkL7ECg9" +
  "Pgj7VftUBfco+ygF+TH5MAX9MfkwBfso+ygF91X7VQXcO/cOK+tDCEGZMZlCiwgc+z6LBUKLMX1BfQjr0/cO69zbCPdV91UF+yj3" +
  "KAX9Mf0wBQ4cCRb5EfdrAfdeHAxsA/n72BX3KPcoBftV91QFPdj7EO4q1AjVfeV81IsIHAgIiwXUi+Wa1ZkIKkL7ECg9Pgj7VftU" +
  "Bfco+ygF+TH5MAX9MfkwBfso+ygF91X7VQXcO/cOK+tDCEGZMZlCiwgc9/iLBUKLMX1BfQjr0/cO69zbCPdV91UF+yj3KAX9Mf0w" +
  "BQ4cBdD4V/dm9zr3ZgH3XhwJJgMcBzC0FflU+VQF/VT5VAX7KfsnBfed+50FHPtyiwX3nfedBfso9ycF/VX9VAX5Vf1UBfco9ycF" +
  "+5z3mwUcBIyLBfuc+5sF/un4bRU33wXd3QUcBjKLBd05BTc3BQ4cCRb4V/dm9zr3ZgH3XhwMbAMcCnW0FflV+VQF/VX5VAX7KPsn" +
  "Bfed+50FHPgsiwX3nfedBfso9ycF/VX9VAX5Vf1UBfco9ycF+5z3mwUcB9KLBfuc+5sFHPhl+G0VN98F3d0FHAl4iwXdOQU3NwUO" +
  "962L93v4OPdQ+Dj3ewH3Zvef+Uv3nAP5XosV+FqL96D3rYv4ZgiL+GP7oPes/FCLCPyWiwWL/R8F+1KLBYv7UAX3UosFi/0fBfef" +
  "93sVi/g4BfgfiwWL91AF/B+LBYv4OAX3e4sF98WL9zP7P4v76QiL++z7M/tA+8yLCA42i/d1+Jf3sfhldwH3Lfef9zn3wwP3LYsV" +
  "+jGLBYv3dQX9JosFixwE8QX7n4sF+Nv9ghXei9DKi9oIi9pGyziLCDiLR0uLPAiLPM9M3osIDnOj+vKj9/CmBh4nkBecjwwJmwwK" +
  "iwwL93AK95wLHATqFQAAAQAAAAQAADsvMZNfDzz1AAMIAAAAAADhgFONAAAAAOGAU9f51P1bFKoI4wAAAAMAAgAAAAAAAAVAAUgF" +
  "0gAyBdIAMgXSADIF0gAyBdIAMgXSADIF0gAyCBsAMgVGAJYF5QBnBeUAZwXHAJYE2ACWBNgAlgTYAJYE2ACWBNgAlgS0AJYF/gBn" +
  "BfcAlgI3AJYCN/+3BG3/8gI3//YCNwCWAjf/pASjAE4FoACWBIYAlgdhAJYGEwCWBhMAlgYmAGcGJgBnBiYAZwYmAGcGJgBnBiYA" +
  "ZwYmAGcIHABnBSkAlgYvAGcFOACWBTQAXwVIAFMF4wCWBeMAlgXjAJYF4wCWBeMAlgXSADIIKQAyBcIANQW1ADIFtQAyBTgAdASY" +
  "AEwEmABMBJgATASYAEwEmABMBJgATASYAEwHTQBMBP4AigT+AIoEqQBZBKkAWQT+AFkEuwBZBLsAWQS7AFkEuwBZBLsAWQMcABQF" +
  "AQBZBOYAigIYAHUCGACKAhj/pwQv/9MCGP/mAhgAigIY/5QCGP/WBI4AigIYAIoDWgCKBzQAigTlAIoE5QCKBN8AWQTfAFkE3wBZ" +
  "BN8AUgTfAFkE3wBZBN8AWQfvAFkE/gCKBP4AWQMtAIoEZQBYBSYAlgLTABQE5gCKBOYAigTqAIoE5gCKBOYAigTmAIoEsgAnBrcA" +
  "LASNADIEtQAnBLUAJwS1ACcEhwB6BUMAjwTAAFkFNABfBKkAWQSCAB4FCQBjBW4AOAVHAGcDYgBeBPwAfgUXAGsFVABrBQgAiwUe" +
  "AGcEnABTBR8AZwUeAGcFTQBZApIApgKSAKYEWQBQBFkAYgL8ALoC/ABNAvwAxAL8AG0DowCNA6MAbQf+AGcC/AC6AvwATQL8AMQC" +
  "/ABtA6MAjQOjAG0H/gBnBSYAGgX+AIIDCAAiAt8A9gKHAM4DCAAiA7kAjQQAAAAIAAAABAcAxAO5AI0EAAAACAAAAAQHAMQCWgCk" +
  "AloApAKbAM0ELwDNBA4ApAQDAKQD1wB4Ai4AeAJaAFICjQB6Ao0ApgemAKYCjQCmAo0ApgKiAHoCjQCmBRMAXQUTAEwFYgCpBWIA" +
  "2AViAM8FYgC7BWIAuAViAMQFYgDABWIAoQViAKkFYgDYBWIAzwViALsFYgC4BWIAxAViAMAFYgChBWIA2gPBAAAD2gBJBFEAkQVQ" +
  "ALsFVQBkB1AAqAOqAHgDxwCbA8UAggTNAFkEnwBvApcAawOhAGYDtQBiBvUATwamAE8HQgBTCAkAyALPAKkCzwCdBOUBDgOdALEC" +
  "qADRAgQAAAIEAAAHogDKCroAyhV0AMoKugDKB6IBAAq6AQAVdAEAB6IBAAq6AQAKugDKDgAAygq6AMoOAADKB6IAygq6AMoVdADK" +
  "CroAygeiAQAKugEAFXQBAAeiAQAKugEACroAyg4AAMoKugDKDgAAygYDABQElQCZAAEAAAfA/hIAABV0+dX2cxSqAAEAAAAAAAAA" +
  "AAAAAAAAAAEBAAQFOgJYAAUAAAUzBM0AAACaBTMEzQAAAs0ArQKfAAACAAcDAAAAAgAEgAAABwAAAAIAAAAAAAAAAFJTTVMAwAAg" +
  "IKwHwP4SAAAHwAHuAAAAAQAAAAAEXgXSAAAAIAAIAAAAEgDeAAMAAQQJAAAAUAAAAAMAAQQJAAEAHABQAAMAAQQJAAIADgBsAAMA" +
  "AQQJAAMATgB6AAMAAQQJAAQAHABQAAMAAQQJAAUANgDIAAMAAQQJAAYAHAD+AAMAAQQJAAcAVAEaAAMAAQQJAAgACAFuAAMAAQQJ" +
  "AAkAIAF2AAMAAQQJAAsAIAGWAAMAAQQJAAwAIAGWAAMAAQQJAA0BIAG2AAMAAQQJAA4ANALWAAMAAQQJABAACgMKAAMAAQQJABEA" +
  "EAMUAAMAAQQJABUACgMKAAMAAQQJABYAEAMUAEMAbwBwAHkAcgBpAGcAaAB0ACAAMgAwADEANgAgAFQAaABlACAASQBuAHQAZQBy" +
  "ACAAUAByAG8AagBlAGMAdAAgAEEAdQB0AGgAbwByAHMASQBuAHQAZQByACAAUwBlAG0AaQBCAG8AbABkAFIAZQBnAHUAbABhAHIA" +
  "NAAuADAAMAAwADsAZwBpAHQALQBhADUAMgAxADMAMQA1ADkANQA7AFIAUwBNAFMAOwBJAG4AdABlAHIALQBTAGUAbQBpAEIAbwBs" +
  "AGQAVgBlAHIAcwBpAG8AbgAgADQALgAwADAAMAA7AGcAaQB0AC0AYQA1ADIAMQAzADEANQA5ADUASQBuAHQAZQByAC0AUwBlAG0A" +
  "aQBCAG8AbABkAEkAbgB0AGUAcgAgAFUASQAgAGEAbgBkACAASQBuAHQAZQByACAAaQBzACAAYQAgAHQAcgBhAGQAZQBtAGEAcgBr" +
  "ACAAbwBmACAAcgBzAG0AcwAuAHIAcwBtAHMAUgBhAHMAbQB1AHMAIABBAG4AZABlAHIAcwBzAG8AbgBoAHQAdABwAHMAOgAvAC8A" +
  "cgBzAG0AcwAuAG0AZQAvAFQAaABpAHMAIABGAG8AbgB0ACAAUwBvAGYAdAB3AGEAcgBlACAAaQBzACAAbABpAGMAZQBuAHMAZQBk" +
  "ACAAdQBuAGQAZQByACAAdABoAGUAIABTAEkATAAgAE8AcABlAG4AIABGAG8AbgB0ACAATABpAGMAZQBuAHMAZQAsACAAVgBlAHIA" +
  "cwBpAG8AbgAgADEALgAxAC4AIABUAGgAaQBzACAAbABpAGMAZQBuAHMAZQAgAGkAcwAgAGEAdgBhAGkAbABhAGIAbABlACAAdwBp" +
  "AHQAaAAgAGEAIABGAEEAUQAgAGEAdAA6ACAAaAB0AHQAcAA6AC8ALwBzAGMAcgBpAHAAdABzAC4AcwBpAGwALgBvAHIAZwAvAE8A" +
  "RgBMAGgAdAB0AHAAOgAvAC8AcwBjAHIAaQBwAHQAcwAuAHMAaQBsAC4AbwByAGcALwBPAEYATABJAG4AdABlAHIAUwBlAG0AaQBC" +
  "AG8AbABkAAAAAAACAAAAAwAAABQAAwABAAAAFAAEAfIAAAAaABAAAwAKAC8AOQB+AKwA/wExAVMgFCAeICIgJiCs//8AAAAgADAA" +
  "OgCgAK4BMQFSIBMgGCAiICYgrP//AAAATgAAAAAAAP8eAADgjwAA4ILgjt/RAAEAGgAAADYAvgDWAAABdgAAAXYAAAAAAAAAAADj" +
  "AIkArACbAHkA3QCIAKsAjQCOAM4AvgCyAKEAswCdALUAtwC7AL0AvACLAJMAAQAJAAoADAANABIAEwAUABUAGwAcAB0AHgAfACEA" +
  "KQAqACsALAAtAC4AMwA0ADUANgA4AI8AoACQAM0AzADfADkAQQBDAEUARgBLAEwATQBOAFUAVgBXAFkAWgBcAGQAZQBmAGcAaQBq" +
  "AHAAcQByAHMAdgCRAJ4AkgDCAOQAigB6AHwAnAB7AJ8A1gDgANEA0wC5AMsA0ADhANIAwQDYANkA3gBsANUAuADiANcA1AC6ANsA" +
  "2gDcAIwABAAFAAYAAwACAAcACAALAA4ADwAQABEAGAAZABoAFgD/ACAAJQAmACcAIwAiAL8AJAAvADAAMQAyADcAdwBoAD0AOgA7" +
  "AD8APAA+AEAARABIAEkASgBHAFIAUwBUAFAAeABbAGAAYQBiAF4AXQDAAF8AbQBuAG8AawB1AEIAdAAoAGMAqQCqALAAsQCtAK4A" +
  "rwAAAAMAAAAAAAD+tQCtAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAwAAAAAAAAAAgANAAEAQQABAEMAVAABAFYAZwABAGkAawAB" +
  "AG0AdgABAHkAegABAH4AfgABAIAAgQABAI8AkAABAJYAlwABANgA2gABANwA3AABAP8BAAABAAAAAQAAAAoAJAAyAAJERkxUAA5s" +
  "YXRuAA4ABAAAAAD//wABAAAAAWtlcm4ACAAAAAEAAAABAAQACQAIAAIACgASAAEAAgAAABAAAQACAAAGsgABANoABAAAAGgBrgGu" +
  "Aa4BrgGuAa4BrgaaBpoGmgG0BoIGggaCBoICOgHCAdAGggaCBoIGmgaaBpoGmgaaBpoGmgHuBpoB/AI6AjoCOgI6AjoCQAJiAnAC" +
  "ggKCAqgGggKyArgCwgLIBoIGggUkBSQFJALSAtwC5gMCAwIC7AMCAwIDAgMQBmwDEAMQAxADHgNwA9wGggOKA6gDwgPcA+IELAaa" +
  "BoIESgSABIYGbAZsBIAEhgSgBKAEoAS2BNAFHgUkBSoGcgZyBmwGmgZyBnwGfAaCBogGmgagAAEAaAABAAIAAwAEAAUABgAHAAoA" +
  "CwAMABIAFAAVABgAGQAbABwAHQAeAB8AIAAhACIAIwAkACUAJgAnACkAKgAtAC4ALwAwADEAMgAzADQANQA2ADcAOABFAEsAUABU" +
  "AFYAVwBYAFsAXQBeAGYAaABpAGoAawBsAG0AbgBvAHAAcQBzAHQAdQB3AHsAfgB/AIMAhACFAIcAiACKAJMAngCgAKkAqgCrAKwA" +
  "rQCuALIAswC0ALgAvAC/AMsAzADNAM4A0ADRANIA0wDUANUA3QD/AQAAAQC7/8wAAwCz/7sAtP9SAMz/uwADALj/owC7/3UAy/+Y" +
  "AAcAof+YALH/owC4/4AAwv+vAMv+9QDO/68A0v+jAAMAiP+7ALP/uwC0/zsADwA8/68AP/+vAEf/mABd/5gAXv+YAGv/mABs/y8A" +
  "dP+7AIj/uwCd/5gAtP9SALb/rwC4/14Au/9eAMz/jAABAMz/mAAIADz/rwBe/6MAiP+YAJP/uwC4/68Au/9pAMv/gADM/14AAwCI" +
  "/5gAuP+7ALv/aQAEALj/owC7/4wAwv+6AMv/mAAJADz/mAA//3QAU/+8AIj/gAC0/zsAuP+YALv/LwC//6MAy/+YAAIAuP+7ALv/" +
  "gAABAMz/4wACAFIARQBUAEUAAQBQAEUAAgC7/1IAy/91AAIAu/+vAMv/uwACAKn/dQCt/3UAAQC7/8YABQCp/5gArf+YALv/rwDL" +
  "/7sAzP+7AAMAu/+vAMv/uwDM/7sAAwC0/2kAu/+7AMz/XgAUAAH/rwAC/68AA/+vAAT/rwAF/68ABv+vAAf/rwAI/68AG/+vAC3/" +
  "jAAz/5gAOP+vAKD/mACp/4wArf+MAK//AACw/wAAsv8vALP/LwC0/y8ABgBOAEUATwBFAFEARQBSAEUAUwBFAFQARQAHALL/zgCz" +
  "/84AtP/OAM3/+QDO//kA0P/1ANL/+QAGAK//owCw/6MAsv/AALP/wAC0/8AAzP+jAAYAg//sAIf/7ACI/6MAm/+MALv/RgDM/rsA" +
  "AQDM/6MAEgAt/4wAM/+AADT/rwA2/2kAN/9pAHD/uwBx/7sAc/+7AHT/uwB1/7sAoP+AAKn/RgCr/7sArP+7AK3/RgDQ/9IA0/+v" +
  "ANT/rwAHAC3/dQAz/7sANv91ADf/dQCg/7sAqf+7AK3/uwANAC3/rwAz/5wANP+LAHD/mABz/5gAdP+YAHX/mACg/5wAqf+pAKr/" +
  "jACt/6kArv+MALv/zAABAIj/gAAGAGz/owCI/3UAm/8AALv/OwDC/6MAzP+vAAUAg//tAIf/6gCJ/+8Asf7pAOP/1gAGAC3/XgAz" +
  "/68ANf+jADb/mAA3/5gAoP+vABMAAf/MAAL/zAAD/8wABP/MAAX/zAAG/8wAB//MAAj/zAAt/14AM/9pADT/aQA1/4wANv9GADf/" +
  "RgA4/4AAhf9pAKD/aQCp/zsArf87AAEALf+MAAEALf+YAFAACQBFAAr/rwAL/68ADABFAA0ARQAOAEUADwBFABAARQARAEUAEgBF" +
  "ABP/rwAUAEUAFQBFABgARQAZAEUAHABFAB0ARQAeAEUAHwBFACAARQAh/68AIv+vACP/rwAk/68AJf+vACb/rwAn/68AKP+vACkA" +
  "RQAq/68AKwBFAC3/jAAu/68AL/+vADD/rwAx/68AMv+vADP/XgBBAEUAQgBFAE0ARQBOACwATwAsAFEALABSACwAUwAsAFQALABV" +
  "AMUAVgBFAFcARQBYAEUAWQBFAFoARQBbAEUAZABFAGYARQBoAEUAcP9eAHP/XgB0/14Adf9eAHcARQB+/6MAf/8jAIH/owCC/4wA" +
  "g/+jAIT/owCG/6MAh/+jAJP/rwCeAEUAoP9eAKn/rwCt/68Azf91AM7/dQDR/68A0v91ANX/owABAIj/uwACAIj/uwDM/3UAAQCI" +
  "/68AAQDMABkABACp/4AAqv91AK3/gACu/3UAAQDM/68AAgA2/7sAN/+7AAIeBgAEAAAegiCGAEEAOwAAAAAAAAAAAAAAAAAeAAAA" +
  "AAAAABEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABkAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAABFAAAAAAAAAAAAAAAAAAAAAAAA/7sAAAAUAAAAAP/aAAD/YP8rAAAAAAAAAAD/xgAAAAAAAP+KAAD/" +
  "2//VAAD/4f+ZAAAAAP+7AAAAAAAAAAD/0gAA/4D/2wAAAAAAAP/nAAAAAAAAAAAAAP+7AAAAAP/pAAAAAAAAAAAAAAAAAAAAAAAA" +
  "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" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAABFAAAAAAAAAAAAAAAAAAAAAP+AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAD/6wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/oAAAAAAAAAAAAAAAAAAAAAAAAAAAAXQAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/+YAAAAAAAAAAP/2AAAAAAAAAAAA" +
  "AP/IAAAAAAAAAAAAAAAAAAAAAP/aAAAAAAAAAAAAAAAAAF0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/bAAAAAAAAAAAAAAAAAAAAAAAA/7sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/rwAA/7IAAAAA" +
  "AAD/uwAA/68AAAAAAAAAFP9N/+z/uwAAAAD/uwAAAAAAAAAAAAAAAP+AAAAArgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAA/5gAAAAAAAAAAAAA/+IAAAAAAAAAAAAAAAAAAAAA/9IAAAAAAAAAAAAAAAAAAAAKAAD/jAAAAAD/kgAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/o/+YAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAP/NAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAA/+gAAAAAAAAAAAAAAAAAAAAAAAAAAABFAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQQAAAAAAWQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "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" +
  "/+kAAAAA/3UAAP+AAAD/r/7eAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/7AAAAAA" +
  "/zsAAAAAAAAAAAAA/9wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/NAAAAAD/Uv7SAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAD/gAAAAAAAAAAAAAD/gAAAAAAAAAAA/zsAAAAAAAAAAP/bAAAAAP9eAAAAAAAAAAAAAP/1AAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAA/04AAAAAAAD+rwAAAAAAAAAAAAAAAAAAAAAAAAAA/4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAA/+H/SQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP7pAAAAAAAA/zsAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAP+jAAAAAAAAAAAAAAAAAAAAAAAZAAAAAAAAAAAAAAAZ//EAGQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAJQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAP+7AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/gAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIgAAAAAAAAAAAAAAAP+7AAAAAAAAAAD/tgAAAAAAAP/WAAAAAAAA" +
  "AAAAAAAAAAD/xwAAAAD/mAAAAAAAAAAA/6MAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/9gAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/7sAAAAAAAAAAAAAAAAAAAAAAAAAAP/C" +
  "AAAAAAAAAAAAAAAA/6n/vwAAAAD/9QAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/uwAAAAAAAAAAAAAAAP+Y/4AAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAA/7sAAAAAAAAAAP+7AAD+9f9GAAAAAAAAAAD/rwAAAAAAAP+A/7sAAP+7AAD/u/+MAAAAAAAAAAAAAAAAAAAA" +
  "AAAA/1IAAP+jAAAAAAAAAAAAAAAAAAAAAP+vAAAAAAAA/5gAAP+7AAD/mAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/3UAAAAA" +
  "AAAAAAAAAAAAAAAAAAD/KwAAAAAAAAAAAAD/SgAAAAAAAAAAAAAAAAAA/7sAAP+AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAD/xgAA//X/bwAA/+kAAAAAAAD/6QAA/+8AAAAAAAAAAP/yAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAA/28AAAAAAAAAAAAAAAAAAAAAAAAAAP+bAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/5j/mAAA/yMAAP+jAAAA" +
  "AAAA/68AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/7sAAAAAALr/AAAAAAD+3v87AAAAAP/gAAAAAP/eAAAAAAAAAAD/if+A" +
  "AAAAAAAAAAAAAAAAACgAAP/jAAAAAAAAAAAAAAAAAAAAAP/OAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACgAAAAAA" +
  "AAAAAAAACgAA/68AAAAAAAD/gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAP/gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAIAFAABAHYAAAB4AHoAdgB+AIIAeQCFAIcAfgCLAJQAgQCWAJYAiwCYAJgAjACdAJ4AjQCgAKEAjwCkAKUAkQCoALAAkwCy" +
  "ALUAnAC3ALoAoAC9AMIApADFAMoAqgDNANUAsADXANkAuQDlAOgAvADyAPUAwAD/AP8AxAABAAEA/wAFAAUABQAFAAUABQAFAAcA" +
  "EQAXABcABAAHAAcABwAHAAcALgAaAAAAAAAYABgAAAAAABgACAAVABsAAAAAAAAABAAEAAQABAAEAAQABAAHACIABAATABIADQAI" +
  "AAgACAAIAAgAJAAjABkADAAMAB4AAgACAAIAAgACAAIAAgAmAAEAAQABAAEAAAABAAEAAQABAAEAHwAcAAIACQAJACUACQAJAAkA" +
  "CQAJABYAAAAAAAIAAgACAAEAAQABAAEAAQABAAEAAQABABwACgAOABEABgADAAMAAwADAAMAAwALACAAIQALAAsACwAUAAAAAQAS" +
  "AAEAAAAAAAAANwAAAD8AKwA4AAAAAAA9ACsANwAAAAAAAAA2ADsANAA1ADQANQA0ADUABAAsAAAALAAAACwAAAAAAAAAAAA+AAAA" +
  "AAAFAA8AAAAAAB0ADwAAAAAAHQAxAC8AMgAyADEALwAtAC0AAAApACkAKQAnAAAAJwAPADkAOgAAAAAAEAAPAB0ADwAQAA8AAAAA" +
  "ABAADwAdAA8AEAAPAAAAAAAzADMAHQA8AAQAMwAqACoAAAAAADAAQAAoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPAA8ADwAQAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAA8ADwAPABAAAAAAAAAAAAAAAAAAAAAAAAAABAABAAEA/wAFAAUABQAFAAUABQAFAAUAAQAEAAQAAQAB" +
  "AAEAAQABAAEAAQAEAAEAAQATABMAAQABABMAIgABAAEAAQABAAEABAAEAAQABAAEAAQABAAEAAEABAABABAADAAJAAkACQAJAAkA" +
  "FgAcABIADQANABcABwAHAAcABwAHAAcABwAHAAEAAQACAAIAAgACAAIAAgACAAIAIwACAAEADgAOAB0ADgAOAA4ADgAVAAEAAQAB" +
  "AAMAAwADAAIAAgACAAIAAgACAAIAAgADAAIAAwALAAEABgAIAAgACAAIAAgACAAKABsAGQAKAAoACgAYAAEAAgAQAAIAAAAAAAAA" +
  "JQAxADkAKAAtAAAAJQA1ADcAAAAAAAAAAAAsADMAKgArACoAKwAqACsABAAAACAAAAAgAAAAIAAAAAAAAAA4AAEAAAAWAA8AAAAA" +
  "ABQADwAAAAAAFAAmACQAJwAnACYAJAAhACEAAAAeAB4AHgAaABoAGgAPAC4ALwAAAAAAEQAPABQADwARAA8AAAAAABEADwAUAA8A" +
  "EQAPAA8AAAApACkAFAA0AAQAKQAfAB8AMAAAADIAOgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA8ADwAPABEAEQAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAANgABAAAACgA8AGgAAkRGTFQADmxhdG4AEgAOAAAACgABQ0FUIAAUAAD/" +
  "/wACAAAAAQAA//8AAwAAAAEAAgADY2FsdAAUY2NtcAAgbG9jbAAmAAAABAAEAAUACAAJAAAAAQAAAAAAAQABAAsAGABGAIgAqADI" +
  "EgoSZBKEEqwURhtgAAQAAAABAAgAAQAeAAIACgAUAAEABAAXAAIAFgABAAQAUQACAFAAAQACABYAUAAGAAAAAQAIAAEACgACABIA" +
  "JgABAAIAHQBXAAEABAAAAAIAuAABAB0AAQAAAAMAAQAEAAAAAgC4AAEAVwABAAAAAgAEAAAAAQAIAAEAEgABAAgAAQAEAFgAAgC4" +
  "AAEAAQBXAAQAAAABAAgAAQASAAEACAABAAQBAAACALgAAQABAB0ABAAAAAEACAABESYACAAWAI4AjgF4AdYB1gPMBXwAOADqAhgC" +
  "IgD0AiwCNgD+AkACSgJUAl4CaAJyAnwChgEIApACmgESAqQCrgEcArgCwgLMAtYC4ALqAvQC/gEmAwgDEgEwAxwDJgE6AzADOgNE" +
  "A04DWANiA2wDdgFEA4ADiAFMA5ADmAFUA6ADqAByAboA6QACALwAOAByAaABqgB8AbQBvgCGAcgB0gHcAeYB8AH6AgQCDgCQAhgC" +
  "IgCaAiwCNgCkAkACSgJUAl4CaAJyAnwChgCuApACmgC4AqQCrgDCArgCwgLMAtYC4ALqAvQC/gDMAwgDEADUAxgDIADcAygDMADk" +
  "AzgA6wAEAKMAowC8AOsABACjAKIAvADrAAQAowChALwA6wAEAKIAowC8AOsABACiAKIAvADrAAQAogChALwA6wAEAKEAowC8AOsA" +
  "BAChAKIAvADrAAQAoQChALwA6gADAKMAvADqAAMAogC8AOoAAwChALwA6gACALwAKwC2AMAAygDUAN4A6ADyAPwBBgEQARoBJAEu" +
  "ATgBQgFMAVYBYAFqAXQBfgGIAZIBnAGmAbABugHEAc4B2AHiAewB9gIAAgoCFAIeAiYCLgI2Aj4CRgBYAPYAAgDEACsAWABiAGwA" +
  "dgCAAIoAlACeAKgAsgC8AMYA0ADaAOQA7gD4AQIBDAEWASABKgE0AT4BSAFSAVwBZgFwAXoBhAGOAZgBogGsAbYBwAHIAdAB2AHg" +
  "AegB8AD4AAQAowCjAMQA+AAEAKMApwDEAPgABACjAKIAxAD4AAQAowCmAMQA+AAEAKMAoQDEAPgABACjAKUAxAD4AAQApwCjAMQA" +
  "+AAEAKcApwDEAPgABACnAKIAxAD4AAQApwCmAMQA+AAEAKcAoQDEAPgABACnAKUAxAD4AAQAogCjAMQA+AAEAKIApwDEAPgABACi" +
  "AKIAxAD4AAQAogCmAMQA+AAEAKIAoQDEAPgABACiAKUAxAD4AAQApgCjAMQA+AAEAKYApwDEAPgABACmAKIAxAD4AAQApgCmAMQA" +
  "+AAEAKYAoQDEAPgABACmAKUAxAD4AAQAoQCjAMQA+AAEAKEApwDEAPgABAChAKIAxAD4AAQAoQCmAMQA+AAEAKEAoQDEAPgABACh" +
  "AKUAxAD4AAQApQCjAMQA+AAEAKUApwDEAPgABAClAKIAxAD4AAQApQCmAMQA+AAEAKUAoQDEAPgABAClAKUAxAD3AAMAowDEAPcA" +
  "AwCnAMQA9wADAKIAxAD3AAMApgDEAPcAAwChAMQA9wADAKUAxAD3AAIAxAAmAE4AWABiAGwAdgCAAIoAlACeAKgAsgC8AMYA0ADa" +
  "AOQA7gD4AQIBDAEWASABKgE0AT4BSAFSAVwBZAFsAXQBfAGEAYwBlAGcAaQBqgDnAAQAowCjAKMA5wAEAKMAowCiAOcABACjAKMA" +
  "oQDnAAQAowCiAKMA5wAEAKMAogCiAOcABACjAKIAoQDnAAQAowChAKMA5wAEAKMAoQCiAOcABACjAKEAoQDnAAQAogCjAKMA5wAE" +
  "AKIAowCiAOcABACiAKMAoQDnAAQAogCiAKMA5wAEAKIAogCiAOcABACiAKIAoQDnAAQAogChAKMA5wAEAKIAoQCiAOcABACiAKEA" +
  "oQDnAAQAoQCjAKMA5wAEAKEAowCiAOcABAChAKMAoQDnAAQAoQCiAKMA5wAEAKEAogCiAOcABAChAKIAoQDnAAQAoQChAKMA5wAE" +
  "AKEAoQCiAOcABAChAKEAoQDmAAMAowCjAOYAAwCjAKIA5gADAKMAoQDmAAMAogCjAOYAAwCiAKIA5gADAKIAoQDmAAMAoQCjAOYA" +
  "AwChAKIA5gADAKEAoQDmAAIAowDmAAIAogEAAgICDAIWAiACKgI0Aj4CSAJSAlwCZgJwAnoChAKOApgCogKsArYCwALKAtQC3gLo" +
  "AvIC/AMGAxADGgMkAy4DOANCA0wDVgNgA2oDdAN+A4gDkgOcA6YDsAO6A8QDzgPYA+ID7AP2BAAECgQUBB4EKAQyBDwERgRQBFoE" +
  "ZARuBHgEggSMBJYEoASqBLQEvgTIBNIE3ATmBPAE+gUEBQ4FGAUiBSwFNgVABUoFVAVeBWgFcgV8BYYFkAWaBaQFrgW4BcIFzAXW" +
  "BeAF6gX0Bf4GCAYSBhwGJgYwBjoGRAZOBlgGYgZsBnYGgAaKBpQGngaoBrIGvAbGBtAG2gbkBu4G+AcCBwwHFgcgByoHNAc+B0gH" +
  "UgdcB2YHcAd6B4QHjgeYB6IHrAe2B8AHygfUB94H6AfyB/wIBggQCBoIJAguCDgIQghMCFYIYAhqCHQIfgiICJIInAimCLAIugjE" +
  "CM4I2AjiCOwI9gkACQoJFAkeCSgJMgk8CUYJUAlaCWQJbgl4CYIJjAmWCaAJqgm0Cb4JyAnSCdwJ5gnwCfoKBAoOChgKIgosCjYK" +
  "QApKClQKXgpoCnIKegqCCooKkgqaCqIKqgqyCroKwgrKCtIK2griCuoK8gr6CwILCgsSCxoLIgsqCzILOgtCC0oLUgtaC2ILagty" +
  "C3oLgguKC5ILmAueC6QA9AAEAKMAowCjAPQABACjAKMApwD0AAQAowCjAKIA9AAEAKMAowCmAPQABACjAKMAoQD0AAQAowCjAKUA" +
  "9AAEAKMApwCjAPQABACjAKcApwD0AAQAowCnAKIA9AAEAKMApwCmAPQABACjAKcAoQD0AAQAowCnAKUA9AAEAKMAogCjAPQABACj" +
  "AKIApwD0AAQAowCiAKIA9AAEAKMAogCmAPQABACjAKIAoQD0AAQAowCiAKUA9AAEAKMApgCjAPQABACjAKYApwD0AAQAowCmAKIA" +
  "9AAEAKMApgCmAPQABACjAKYAoQD0AAQAowCmAKUA9AAEAKMAoQCjAPQABACjAKEApwD0AAQAowChAKIA9AAEAKMAoQCmAPQABACj" +
  "AKEAoQD0AAQAowChAKUA9AAEAKMApQCjAPQABACjAKUApwD0AAQAowClAKIA9AAEAKMApQCmAPQABACjAKUAoQD0AAQAowClAKUA" +
  "9AAEAKcAowCjAPQABACnAKMApwD0AAQApwCjAKIA9AAEAKcAowCmAPQABACnAKMAoQD0AAQApwCjAKUA9AAEAKcApwCjAPQABACn" +
  "AKcApwD0AAQApwCnAKIA9AAEAKcApwCmAPQABACnAKcAoQD0AAQApwCnAKUA9AAEAKcAogCjAPQABACnAKIApwD0AAQApwCiAKIA" +
  "9AAEAKcAogCmAPQABACnAKIAoQD0AAQApwCiAKUA9AAEAKcApgCjAPQABACnAKYApwD0AAQApwCmAKIA9AAEAKcApgCmAPQABACn" +
  "AKYAoQD0AAQApwCmAKUA9AAEAKcAoQCjAPQABACnAKEApwD0AAQApwChAKIA9AAEAKcAoQCmAPQABACnAKEAoQD0AAQApwChAKUA" +
  "9AAEAKcApQCjAPQABACnAKUApwD0AAQApwClAKIA9AAEAKcApQCmAPQABACnAKUAoQD0AAQApwClAKUA9AAEAKIAowCjAPQABACi" +
  "AKMApwD0AAQAogCjAKIA9AAEAKIAowCmAPQABACiAKMAoQD0AAQAogCjAKUA9AAEAKIApwCjAPQABACiAKcApwD0AAQAogCnAKIA" +
  "9AAEAKIApwCmAPQABACiAKcAoQD0AAQAogCnAKUA9AAEAKIAogCjAPQABACiAKIApwD0AAQAogCiAKIA9AAEAKIAogCmAPQABACi" +
  "AKIAoQD0AAQAogCiAKUA9AAEAKIApgCjAPQABACiAKYApwD0AAQAogCmAKIA9AAEAKIApgCmAPQABACiAKYAoQD0AAQAogCmAKUA" +
  "9AAEAKIAoQCjAPQABACiAKEApwD0AAQAogChAKIA9AAEAKIAoQCmAPQABACiAKEAoQD0AAQAogChAKUA9AAEAKIApQCjAPQABACi" +
  "AKUApwD0AAQAogClAKIA9AAEAKIApQCmAPQABACiAKUAoQD0AAQAogClAKUA9AAEAKYAowCjAPQABACmAKMApwD0AAQApgCjAKIA" +
  "9AAEAKYAowCmAPQABACmAKMAoQD0AAQApgCjAKUA9AAEAKYApwCjAPQABACmAKcApwD0AAQApgCnAKIA9AAEAKYApwCmAPQABACm" +
  "AKcAoQD0AAQApgCnAKUA9AAEAKYAogCjAPQABACmAKIApwD0AAQApgCiAKIA9AAEAKYAogCmAPQABACmAKIAoQD0AAQApgCiAKUA" +
  "9AAEAKYApgCjAPQABACmAKYApwD0AAQApgCmAKIA9AAEAKYApgCmAPQABACmAKYAoQD0AAQApgCmAKUA9AAEAKYAoQCjAPQABACm" +
  "AKEApwD0AAQApgChAKIA9AAEAKYAoQCmAPQABACmAKEAoQD0AAQApgChAKUA9AAEAKYApQCjAPQABACmAKUApwD0AAQApgClAKIA" +
  "9AAEAKYApQCmAPQABACmAKUAoQD0AAQApgClAKUA9AAEAKEAowCjAPQABAChAKMApwD0AAQAoQCjAKIA9AAEAKEAowCmAPQABACh" +
  "AKMAoQD0AAQAoQCjAKUA9AAEAKEApwCjAPQABAChAKcApwD0AAQAoQCnAKIA9AAEAKEApwCmAPQABAChAKcAoQD0AAQAoQCnAKUA" +
  "9AAEAKEAogCjAPQABAChAKIApwD0AAQAoQCiAKIA9AAEAKEAogCmAPQABAChAKIAoQD0AAQAoQCiAKUA9AAEAKEApgCjAPQABACh" +
  "AKYApwD0AAQAoQCmAKIA9AAEAKEApgCmAPQABAChAKYAoQD0AAQAoQCmAKUA9AAEAKEAoQCjAPQABAChAKEApwD0AAQAoQChAKIA" +
  "9AAEAKEAoQCmAPQABAChAKEAoQD0AAQAoQChAKUA9AAEAKEApQCjAPQABAChAKUApwD0AAQAoQClAKIA9AAEAKEApQCmAPQABACh" +
  "AKUAoQD0AAQAoQClAKUA9AAEAKUAowCjAPQABAClAKMApwD0AAQApQCjAKIA9AAEAKUAowCmAPQABAClAKMAoQD0AAQApQCjAKUA" +
  "9AAEAKUApwCjAPQABAClAKcApwD0AAQApQCnAKIA9AAEAKUApwCmAPQABAClAKcAoQD0AAQApQCnAKUA9AAEAKUAogCjAPQABACl" +
  "AKIApwD0AAQApQCiAKIA9AAEAKUAogCmAPQABAClAKIAoQD0AAQApQCiAKUA9AAEAKUApgCjAPQABAClAKYApwD0AAQApQCmAKIA" +
  "9AAEAKUApgCmAPQABAClAKYAoQD0AAQApQCmAKUA9AAEAKUAoQCjAPQABAClAKEApwD0AAQApQChAKIA9AAEAKUAoQCmAPQABACl" +
  "AKEAoQD0AAQApQChAKUA9AAEAKUApQCjAPQABAClAKUApwD0AAQApQClAKIA9AAEAKUApQCmAPQABAClAKUAoQD0AAQApQClAKUA" +
  "8wADAKMAowDzAAMAowCnAPMAAwCjAKIA8wADAKMApgDzAAMAowChAPMAAwCjAKUA8wADAKcAowDzAAMApwCnAPMAAwCnAKIA8wAD" +
  "AKcApgDzAAMApwChAPMAAwCnAKUA8wADAKIAowDzAAMAogCnAPMAAwCiAKIA8wADAKIApgDzAAMAogChAPMAAwCiAKUA8wADAKYA" +
  "owDzAAMApgCnAPMAAwCmAKIA8wADAKYApgDzAAMApgChAPMAAwCmAKUA8wADAKEAowDzAAMAoQCnAPMAAwChAKIA8wADAKEApgDz" +
  "AAMAoQChAPMAAwChAKUA8wADAKUAowDzAAMApQCnAPMAAwClAKIA8wADAKUApgDzAAMApQChAPMAAwClAKUA8wACAKMA8wACAKcA" +
  "8wACAKIA8wACAKYAAQAIAKEAogCjAKUApgCnALsAwwAGAAAABAAOAB4ALgBAAAMAAAACAFwC3gABCT4AAAADAAAAAgBsADQAAQku" +
  "AAAAAwAAAAIAPAK+AAAAAQAAAAYAAwAAAAIASgASAAAAAQAAAAcAAQACAKEApQAEAAAAAQAIAAEACAABAA4AAQABALsAAQAEAOUA" +
  "AgChAAQAAAABAAgAAQAIAAEADgABAAEAwwACAAYADADyAAIAoQDyAAIApQAEAAAAAQAIAAEBfgAIABYATABmASgBRgFQAVoBbAAH" +
  "ABAAGgAiACoBBgAwAQwA8QAEAL0AvQC8AOgAAwC9AL0A8AADAL0AvADuAAIA6QDvAAIA6gAFAAwA5ADsABQA9ADtAAMAvQC8AOwA" +
  "AgC8ABIAJgAwADoARABOAFgAYgBsAHYAfgCGAI4AlgCeAKYArgC2ALwA/gAEAL0AvQC8AP4ABAC9AL0AxAD+AAQAvQDFALwA/gAE" +
  "AL0AxQDEAP4ABADFAL0AvAD+AAQAxQC9AMQA/gAEAMUAxQC8AP4ABADFAMUAxAD1AAMAvQC9APUAAwC9AMUA/QADAL0AvAD9AAMA" +
  "vQDEAPUAAwDFAL0A9QADAMUAxQD9AAMAxQC8AP0AAwDFAMQA+wACAPYA/AACAPcAAwAIABAAGAD6AAMAvQDEAPoAAwDFAMQA+QAC" +
  "AMQAAQAEAO4AAgC8AAEABADvAAIAvAACAAYADAD7AAIAvAD7AAIAxAACAAYADAD8AAIAvAD8AAIAxAABAAgAuwC9AMMAxQDlAOYA" +
  "8gDzAAYAAAA+AIIAnAC2ANAA8gEkATYBSgFgAXgBigGcAbABxAHaAeoB/AIQAiICdAKCApICpAKyAsIC8AMEAxYDKgNAA1IDZgN8" +
  "A5QDrgPCA9gD8AQKBCYEPARUBG4EigUWBWAFdAWKBaIFuAXQBeoGAgYcBkAGVAZqBoAGmAa4BtAG6gADAAAAAQAUAAIAhABoAAEA" +
  "AAAKAAEAAQC1AAMAAQB6AAEAFAABAE4AAQAAAAoAAQABAKEAAwABAGAAAQAUAAEANAABAAAACgABAAEAogADAAEARgABABQAAQAa" +
  "AAEAAAAKAAEAAQCjAAEAAgCOAJUAAwACABQAJAABACwAAAABAAAACgABAAYAoQCiAKMApQCmAKcAAQACALUAtgABAAEAjgADAAMB" +
  "RgQyAbAAAQQyAAAAAAADAAQBNAE0BCABngABBCAAAAAAAAMABQEgASABIAQMAYoAAQQMAAAAAAADAAYBCgEKAQoBCgP2AXQAAQP2" +
  "AAAAAAADAAID3gFcAAED3gABAL4AAAADAAEBSgABA8wAAgV+AKwAAAADAAEBOAABA7oAAwVsBWwAmgAAAAMAAgOmASQAAQOmAAIF" +
  "WACGAAAAAwACA5IBEAABA5IAAwVEBUQAcgAAAAMAAQD6AAEDfAABAFwAAAADAAAAAQNsAAMATADqA2wAAAADAAAAAQNaAAQAOgBu" +
  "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" +
  "FgAA";

const FONT_LIGHT_B64 =
  "T1RUTwAMAIAAAwBAQ0ZGIHBy3uQAAADUAAB3RUdERUYG6wcwAACC8AAAAF5HUE9T+yfscAAAg1AAACheR1NVQlPKf40AAKuwAAAc" +
  "Sk9TLzJv8xHfAAB8fAAAAGBjbWFwz85TOQAAgMgAAAIGaGVhZDD78qUAAHgcAAAANmhoZWEWpAw1AAB8WAAAACRobXR4RNuP2wAA" +
  "eFQAAAQEbWF4cAEBUAAAAADMAAAABm5hbWVgHI6bAAB83AAAA+pwb3N0/pcAbQAAgtAAAAAgAABQAAEBAAABAAQCAAEBAQxJbnRl" +
  "ci1MaWdodAABAQFE+FUA+FYB+FcMAPhYAvhZA/gWBPwADAP3AQwEHkiCjI+Lix5IgoyPi4sMBxz6N/0iHBSqHAjXBfqED6wcdyQS" +
  "HAW/EQA/AgABABEAIQAlACwAMAA+AE0AXQBuAHwAiwCSAJ0AqACzAL4AywDVAN4A6gD0AP0BCgEVASMBMgE/AUcBTwFZAWABaQFw" +
  "AX4BhQGPAZ0BrAG5AcAByQHQAdwB4wHxAf0CEAIcAisCPgJSAmQCcAJ+AooCmwKnAqsCrgLYAwADCwMQSWRpZXJlc2lzLmRvdWJs" +
  "ZWlkaWVyZXNpcy5kb3VibGVsZG90dW5pMDBCNUV1cm9wYXJlbmxlZnQuY2FzZXBhcmVucmlnaHQuY2FzZWJyYWNrZXRsZWZ0LmNh" +
  "c2VicmFja2V0cmlnaHQuY2FzZWJyYWNlbGVmdC5jYXNlYnJhY2VyaWdodC5jYXNlYXQuY2FzZWh5cGhlbi5jYXNlZW5kYXNoLmNh" +
  "c2VlbWRhc2guY2FzZWJ1bGxldC5jYXNlcXVvdGVyZXZlcnNlZGNvbG9uLmNhc2VsZXNzLmNhc2VncmVhdGVyLmNhc2VlcXVhbC5j" +
  "YXNlcGx1cy5jYXNlbXVsdGlwbHkuY2FzZWRpdmlkZS5jYXNlcGx1c21pbnVzLmNhc2Vhc2NpaXRpbGRlLmNhc2Vhc3Rlcmlzay5j" +
  "YXNlb25lLnN1cHN0d28uc3Vwc3RocmVlLnN1cHN1bmkwMEEwYXJyb3dsZWZ0dW5pMjdGNWxlZnRMb25nQXJyb3cydW5pMjdGOGFy" +
  "cm93cmlnaHRyaWdodExvbmdBcnJvd3JpZ2h0TG9uZ0Fycm93MmFycm93ZGJscmlnaHR1bmkyN0Y5YXJyb3dib3RodW5pMjdGN2Fy" +
  "cm93ZGJsYm90aHVuaTI3RkFhcnJvd2xlZnQuY2FzZXVuaTI3RjUuY2FzZWxlZnRMb25nQXJyb3cyLmNhc2V1bmkyN0Y4LmNhc2Vh" +
  "cnJvd3JpZ2h0LmNhc2VyaWdodExvbmdBcnJvdy5jYXNlcmlnaHRMb25nQXJyb3cyLmNhc2VhcnJvd2RibHJpZ2h0LmNhc2V1bmky" +
  "N0Y5LmNhc2VhcnJvd2JvdGguY2FzZXVuaTI3RjcuY2FzZWFycm93ZGJsYm90aC5jYXNldW5pMjdGQS5jYXNlTGRvdDQuMEludGVy" +
  "IFVJIGFuZCBJbnRlciBpcyBhIHRyYWRlbWFyayBvZiByc21zLkNvcHlyaWdodCAyMDE2IFRoZSBJbnRlciBQcm9qZWN0IEF1dGhv" +
  "cnNJbnRlciBMaWdodEludGVyAAABACIAAK0AALAAAK4AAKsBAK8AAIoAACMBALEAACUBALUAALICACcDALgAAYcAALkAALYBACsE" +
  "ALoAADAAAL0AAL8AAI0AAL4AALsBAI4AADEFAMQAAMECADcDAMUAADsAAEIAAMgFAJAAAEMAAKIAAEQAAM4AAEUBANEBAM8BAEcD" +
  "AJEAANUAAYgAANYAANMBAEsCAYkAAE4BANcAAFAAANoAANwAAJMAANsAANgBAJQAAFEDAJUAAFUBAOAAAYoAAOEAAN4BAFcDAOMA" +
  "AOIAAFsAAJ0AAKcAAAUAAGEAAGQAAGIAAYsAABEJAAcAAAIAAGAAACAAAHsAAAkBADwAAD4AAFwAAF4AACEAAYwGAAQAAGcAABAA" +
  "AF0AAKAAAD0AAA4AAG8AAIkAAHQAAZMDAEEAAAgAAGgAAAMAAGkAAHcAAHYAAHUAAZcAAA0AAA8AAHkAABsAAZgAABwAAHIAAGoA" +
  "AHgAAB0AAB8AAB4AAAwAAKgAAJ8AAJwAAF8AAZkHAJcAAEAAAD8AAAsAAaEAAKUAAKoAAKEAAIsAAI8AAHMAAGYAAaICAJsAAJ4A" +
  "AKMAAAYAAH0AAHwAAIMAAIAAAIUAAAEAAaUaAJoAAcAAAQECAAEABABgAQUBoQIPAn0DDgO5BCgExwU8BewGSAaLBuAHNQeuCEAI" +
  "egkCCUkJawnYCoIKtwrsC0cLoAvvDBcMpg0HDa8OJA7nD6QQWhDhEWgSFBKcEv8TmhQRFMEU9BVQFb4WLBa/F2kXsBhHGKoY7xlF" +
  "GZoaThsUG/0dBR3LHtQf1SDdIX8iFSKEIy4jziROJRklqyY9JvMnWCgiKIQozSjrKVMp9SokKlMqqCsQK1kreyvCLF0szi2LLf4u" +
  "vS93MCEwpjErMdUyvzNbM/Y0UDToNZk1/jZuNzI3rjgwOLI5WjmZOi46jTrsO5Y8CDxNPLw9cT5NPtY/SkAGQMNBN0FrQeFCmkL+" +
  "Q4VENkRmRUpF+UbgRzNHgEghSMFJCElPSYNJuEpASsJL5UwsTHNMp0zcTWRN5k8JT59QY1CEUKVQ01DzURFRLlFPUYxRqlHHUehS" +
  "JVJCUmBSgVK6UudTFlNFU2NTgVOfU9NUSlSeVO1VLFVaVZ5V4lYRVj9WcFatVu1XU1emWAZYNlhlWJZY01kTWXlZyloqWk9aa1qa" +
  "WvNbT1wZXPhdZl4JXntevF+9X+5gV2D1YaFiOmNPZE9kcGSRZORlBGVWZVllXGWvZgVmPWaNZuJnO2d2Z8VoGGiiaSxpmGoEalVq" +
  "qWrfay1rgGvXbBBsXWyubTZtvm4obpJvD29f9wQO9yegdvhP9xL5uvcHi3cSxBwE8RPYxIsV9yuLBfcy+E8F+RmLBfc1/E8F9yqL" +
  "Bfy7HAXSBfs8iwX7VP4tFfcl+CkFE+is6bb3FMH3RwjB+0W1+xGvKAj3J/wpBQ73J6B2+E/3Evm69weLd/d391ES+Bf3Ufd291ET" +
  "3sSLFfcriwX3MvhPBfkZiwX3NfxPBfcqiwX8uxwF0gX7PIsF+1T+LRX3JfgpBRPurOm29xTB90cIwftFtfsRrygI9yf8KQX8d/r8" +
  "Fb+LtbaLvwiLv2G1V4sIVothYYtXCItXtWDAiwj4M4sVv4u1tou/CIu/YbVXiwhWi2Fhi1cIi1e1YMCLCA73J6B2+E/3Evm69weL" +
  "d/dz74bwEvgm7xPWxIsV9yuLBfcy+E8F+RmLBfc1/E8F9yqLBfy7HAXSBfs8iwX7VP4tFfcl+CkFE+qs6bb3FMH3RwjB+0W1+xGv" +
  "KAj3J/wpBfsm+vgV5ovF1ZP3CAgpiwWBS3RxYosIQ4tP6/sCiwgT1ieLVTuF+wMI74sFjryktLmLCBPqy4vXLPKLCA73J6B2+E/3" +
  "Evm69weLdxLEHATxE9jEixX3K4sF9zL4TwX5GYsF9zX8TwX3KosF/LscBdIF+zyLBftU/i0V9yX4KQUT6KzptvcUwfdHCMH7RbX7" +
  "Ea8oCPcn/CkF+936xRX3BosF+yX3tAX7LosFDvcnoHb4T/cS+br3B4t3EsQcBPET2MSLFfcriwX3MvhPBfkZiwX3NfxPBfcqiwX8" +
  "uxwF0gX7PIsF+1T+LRX3JfgpBRPorOm29xTB90cIwftFtfsRrygI9yf8KQX75frFFfcGiwX3Tfe0BfsuiwUO9yegdvhP9xL5uvcH" +
  "i3f3TPeqNeESxBwE8RPWxIsV9yuLBfcy+E8F+RmLBfc1/E8F9yqLBfy7HAXSBfs8iwX7VP4tFfcl+CkFE+qs6bb3FMH3RwjB+0W1" +
  "+xGvKAj3J/wpBfxR+tEVE9b3PfdUBRPa9zv7VAX3HosFi5MFE9b7i/eiBfsKiwUT2vuJ+6IFi4MFDvcnoHb4T/cS+br3B4t37+73" +
  "iu4S+F/294r2E9/EixX3K4sF9zL4TwX5GYsF9zX8TwX3KosF/LscBdIF+zyLBftU/i0V9yX4KQUT76zptvcUwfdHCMH7RbX7Ea8o" +
  "CPcn/CkF+6j6fRX3FIvx7ov3DwiL9w8l7vsUiwj7FIslKIv7DwiL+w/xKPcUiwiL7hVHi1TBi9AIi8/BwtCLCNCLwVSLRwiLRlRV" +
  "R4sIDvmfi/cT99L3DfcI9xP4vvcTKuwS+nf3HBP0xIsV9zCLBfdr+FEF+MuLBYv8UQX6AYsFi/cTBf15iwWL+L8F+T6LBYv3EwX9" +
  "PosFi/i+BflqiwWL9xMF/sKLBfvB/jAVE+z4IvnPBfcDiwWL/c8FDu2L9xP4zPcO+Lb3ExL3Wfci+S73HTz3HRP091mLFfiriwX3" +
  "04v3Kfc5i/d3CIv3dfsu9xz7IpUIi5cFE/j3G67y9Iv3TgiL93P7J/c6+7eLCPyPiwX3Ihz6rRWL+MwF+CCLBRP091qL9xb7Gov7" +
  "PAiL+y0g+wX7d4sI/Br5RhWL+LYF9/6LBRP4912L8vsBi/swCIv7NvsJ+wv7QosIDveXd/cZHATw9xkB9xf3HgP5nXcV99SL93T3" +
  "bLr3pAj7IosFYftf+0L7LPt9iwj7rIv7ePdxi/guCIv4Lfd493T3rIsI932L90L7K7X7YAj3IosFW/en+3X3afvSiwj8DYv7ofu+" +
  "i/xoCIv8Z/eh+734DYsIDveX/D3g9zba2/cYHATw9xkB9xf3HvkF8wP5NPw9FfcEiwX3JIvRwov3AgiL803A+xOPCJPbBfe/nPdj" +
  "92W495kI+yKLBWH7X/tC+yz7fYsI+6yL+3j3cYv4LgiL+C33ePd096yLCPd9i/dC+yu1+2AI9yKLBVv3p/t192n70osI/A2L+6H7" +
  "vov8aAiL/FT3jPu49/V0CHL7MwXViwXbi6xxi1QIi1Npcj6LCPsDiwUO94WL9xMcBNT3EwH3Wfci+fX3HgP5EYsV+FWL95T3rIv4" +
  "aQiL+GL7kPer/D+LCPxmiwWLHPouBfci9xMVixwE1AX3z4sF9/uL91P7e4v8EwiL/Bn7V/t9/BCLCA5+i/cT+MP3E/i69xMB91n3" +
  "IgP3WYsV+giLBYv3EwX9eosFi/jDBfk+iwWL9xMF/T6LBYv4ugX5bIsFi/cTBf36iwUOfov3E/jD9xP4uvcTAfdZ9yID91mLFfoI" +
  "iwWL9xMF/XqLBYv4wwX5PosFi/cTBf0+iwWL+LoF+WyLBYv3EwX9+osF+Bn3LBX3BosF+yT3tAX7LosFDn6L9xP4w/cT+Lr3EwH3" +
  "WfciA/dZixX6CIsFi/cTBf16iwWL+MMF+T6LBYv3EwX9PosFi/i6BflsiwWL9xMF/fqLBfgS9ywV9wWLBfdN97QF+y6LBQ5+i/cT" +
  "+MP3E/i69xP3OPeqNeES91n3IhP091mLFfoIiwWL9xMF/XqLBYv4wwX5PosFi/cTBf0+iwWL+LoF+WyLBYv3EwX9+osF96X3OBUT" +
  "7Pc991QFE/T3O/tUBfceiwWLkwUT7PuK96IF+wqLBRP0+4r7ogWLgwUOfov3E/jD9xP4uvcT92P3URL3WfciifdR93b3UhP691mL" +
  "FfoIiwWL9xMF/XqLBYv4wwX5PosFi/cTBf0+iwWL+LoF+WyLBYv3EwX9+osF+R73YxW/i7a2i78Ii79gtVeLCFeLYGGLVwiLV7Zg" +
  "v4sIE/b8M4sVv4u1tou/CIu/YbVXiwhWi2Fhi1cIi1e1YMCLCA5woHb5MvcT+Mr3EwH3WfciA/dZixX3IosFi/kyBfkkiwWL9xMF" +
  "/SSLBYv4ygX5aYsFi/cTBf33iwUO97d39xn4ePcS+SL3GQH3F/ce+mL3HwP5o3cV9/SL94v3h4v4DQiL9w8F/M2LBYv7EgX4QosF" +
  "hvu9+0r7T/uliwj7wIv7aveAi/gfCIv4I/ds9373tYsI94aL9zH7M7/7Vwj3JosFW/ec+3T3c/vaiwj8Dov7nPu+i/xoCIv8ZveZ" +
  "+774G4sIDvewoHb5TvcT+S13AfdZ9yL52vciA/dZixX3IosFi/lOBfnaiwWL/U4F9yKLBYscBdIF+yKLBYv9LQX92osFi/ktBfsi" +
  "iwUO/UugdhwF0ncB91n3IgP35xwF0hX7IosFixz6LgX3IosFDv1LoHYcBdJ393f3UQFp91G19yK191ID9+ccBdIV+yKLBYsc+i4F" +
  "9yKLBfcdHAahFb+LtraLvwiLv2C1V4sIV4tgYYtXCItXtmC/iwj8M4sVv4u1tou/CIu/YbVXiwhWi2Fhi1cIi1e1YMCLCA77M6B2" +
  "HAXSd/d391ESyfdSVPci7PdR9wH3Ikj3URPq9+ccBdIV+yKLBYsc+i4F9yKLBfitHAXSFfsiiwWLHPouBfciiwUT9f1jHAahFb+L" +
  "traLvwiLv2C1V4sIV4tgYYtXCItXtmC/iwj4CosVv4u1tou/CIu/YbVXiwhWi2Fhi1cIi1e1YMCLCPgJixW/i7W2i78Ii79htVeL" +
  "CFaLYWGLVwiLV7VgwIsIDv1LoHYcBdJ3AfdZ9yID9+ccBdIV+yKLBYsc+i4F9yKLBfsQHAZqFfcGiwX7JPe0BfsuiwUO/UugdhwF" +
  "0ncB91n3IgP35xwF0hX7IosFixz6LgX3IosF+xccBmoV9wWLBfdN97QF+y6LBQ79S6B2HAXSd/dM96o14RL3WfciE9j35xwF0hX7" +
  "IosFixz6LgX3IosFE+j7hBwGdhUT2Pc991QFE+j3O/tUBfceiwWLkwUT2PuK96IF+wqLBRPo+4r7ogWLgwUORHf3ExwFZ3cB9wz3" +
  "IvjO9yID+Ld3FfeUi/c/9zSL96gIi/rGBfsiiwWL/sYFi/ta+wP7A/tCiwj7Qov7A/cDi/daCIvXBfsiiwWLPwWL+6j3QPs095OL" +
  "CA7ooHYcBdJ3AfdZ9yID91mLFfciiwWL+I8F93b3hAX4p/1/Bfc9iwX87vngBfju+RoF+0+LBfxj/IgFKSEzJjD7BQiM98MFi/iZ" +
  "BfsiiwUOP4v3ExwFU3cB91n3IwP3WYsV+eeLBYv3EwX9WIsFixwFUwX7I4sFDvj4oHYcBTX3Mfsw9zCLdxL3WfccHASW9yATnPdZ" +
  "ixX3HIsFi/pGBRPMi/cAiPcsifcTCMD7K7/7KK8zCPga/kYF9xGLBfgX+kYFE6yv5cL3K7z3JwiJ+xuJ+yiLIgiL/kYF9yCLBYsc" +
  "BdIF+16LBfwx/pIFbD5g+xVoIQhp9wFf9xRt1gj8NPqSBfteiwUO99egdhwF0ncB91n3I/oA9yID91mLFfcjiwWL+kMFi9uF9xmF" +
  "9zQI8ftAxyjQJAj5Dv5CBfc5iwWLHAXSBfsiiwWL/m4FizWN+wuT+xYIR/cRRvcBWtYI/Tv6iAX7OIsFDvfXoHYcBdJ393PvhvAS" +
  "91n3I/cr7/kF9yIT2vdZixX3I4sFi/pDBYvbhfcZhfc0CPH7QMco0CQI+Q7+QgX3OYsFixwF0gX7IosFi/5uBYs1jfsLk/sWCEf3" +
  "EUb3AVrWCP07+ogF+ziLBRPq+Vv3XxXmi8XVk/cICCmLBYFLdHFiiwhDi0/r+wKLCBPeJ4tVO4X7AwjviwWOvKS0uYsIE+rLi9cs" +
  "8osIDvfWd/cZHATw9xkB9xf3HvqM9x4D+Z53FfgNi/eg976L+GYIi/hn+6D3v/wNiwj8DYv7ovu/i/xnCIv8Zveh+774DosIi/cZ" +
  "Ffu5i/ts94CL+B8Ii/gi9273f/e3iwj3tov3bft/i/wiCIv8IPtt+3/7tosIDvfWd/cZHATw9xn3T/dRAfcX9x73Y/dR93b3Ufdh" +
  "9x4D+Z53FfgNi/eg976L+GYIi/hn+6D3v/wNiwj8DYv7ovu/i/xnCIv8Zveh+774DosIi/cZFfu5i/ts94CL+B8Ii/gi9273f/e3" +
  "iwj3tov3bft/i/wiCIv8IPtt+3/7tosI92QcBjAVv4u1tou/CIu/YbVXiwhWi2Fhi1cIi1e1YMCLCPwzixW/i7W2i78Ii79htVeL" +
  "CFaLYWGLVwiLV7VgwIsIDvfWd/cZHATw9xn3S++G8BL3F/ce93Lv+Ur3HhPa+Z53FfgNi/eg976L+GYIi/hn+6D3v/wNiwj8DYv7" +
  "ovu/i/xnCIv8Zveh+774DosIi/cZFfu5i/ts94CL+B8Ii/gi9273f/e3iwj3tov3bft/i/wiCIv8IPtt+3/7tosIE+r3FhwGLBXm" +
  "i8XVk/cICCmLBYFLdHFiiwhDi0/r+wKLCBPeJ4tVO4X7AwjviwWOvKS0uYsIE+rLi9cs8osIDvfWd/cZHATw9xkB9xf3HvqM9x4D" +
  "+Z53FfgNi/eg976L+GYIi/eBRvdW+wr3Ggjw9ycFKNAFMPsZBSXX+xK1+yGLCPwNi/ui+7+L/GcIi/uB0ftW9wr7GQgn+yYF7kYF" +
  "5vcZBfE/9xJh9yGLCPwO99IVOfcAWvcri/dPCIv4Ivdu93/3t4sI9wOL7mndSwj7uBz7chX7A4snrTrKCPky+mgF3CC7+yyL+08I" +
  "i/wg+237f/u2iwgO99Z39xkcBPD3GQH3F/ce+oz3HgP5nncV+A2L96D3vov4ZgiL+Gf7oPe//A2LCPwNi/ui+7+L/GcIi/xm96H7" +
  "vvgOiwiL9xkV+7mL+2z3gIv4HwiL+CL3bvd/97eLCPe2i/dt+3+L/CIIi/wg+237f/u2iwhWHAX5FfcGiwX7Jfe0BfsuiwUO99Z3" +
  "9xkcBPD3GQH3F/ce+oz3HgP5nncV+A2L96D3vov4ZgiL+Gf7oPe//A2LCPwNi/ui+7+L/GcIi/xm96H7vvgOiwiL9xkV+7mL+2z3" +
  "gIv4HwiL+CL3bvd/97eLCPe2i/dt+3+L/CIIi/wg+237f/u2iwhOHAX5FfcGiwX3Tfe0BfsuiwUO99Z39xkcBPD3Gfck96o14RL3" +
  "F/ce+oz3HhPs+Z53FfgNi/eg976L+GYIi/hn+6D3v/wNiwj8DYv7ovu/i/xnCIv8Zveh+774DosIi/cZFfu5i/ts94CL+B8Ii/gi" +
  "9273f/e3iwj3tov3bft/i/wiCIv8IPtt+3/7tosI+z0cBgUVE9z3PfdUBRPs9zv7VAX3HosFi5MFE9z7i/eiBfsKiwUT7PuJ+6IF" +
  "i4MFDvmVi/cT+MP3E/i59xT7E/cTEvcX9x75WvciE9z5o4sV+syLBYv3EwX9eosFi/jDBfk+iwWL9xMF/T6LBYv4ugX5bIsFi/cT" +
  "Bf6+iwX8FYv7n/u/i/xTCIv8T/ef+8H4FYsI91j3ExX7WIsF+8eL+2P3jIv4BQgT7Iv4C/dl94j3xYoI91iLBQ7BoHb4yvcT+TL3" +
  "EwH3Wfci+UD3IQP3WYsV9yKLBYv4ygX37YsF986L9zr3XIv3mwiL95n7Ovdc+8+LCPx6iwX3Iv2xFYv5MgX35osF93yL9wb7IYv7" +
  "VQiL+1b7Bvsi+3uLCA731nf3GRwE8PcZAfcX9x76jPceA/medxX3AIvto+G5CPci+1IF9yuLBftV95UF9zL3Fur3b4v3qgiL+Gf7" +
  "oPe//A2LCPwNi/ui+7+L/GcIi/xm96H7vvgOiwh1+HoV93z7xwVMbUR7P4sI+7mL+2z3gIv4HwiL+CL3bvd/97eLCPe2i/dt+3+L" +
  "/CIIi/t9P/tG+w0hCPtJ94MFDs6gdvjr9xT5EPcTAfdZ9yL5QPchA/dZixX3IosFi/jrBfftiwWei52MnYwI99f87QX3OIsF++r5" +
  "CQX3TMjr9yyL91sIi/eb+zr3TvvPiwj8eosF9yL9jxWL+RAF9+aLBfd8i/cG+xOL+1cIi/tU+wb7Dvt7iwgOyXL3FRwE//cUEvc9" +
  "9x/5Tfcf+wv3HxPo+RlyFffYi/dX90mL94UIi/eK+2ru+1TCCPswuAX7JLX7KtKL9y4Ii/cz9yL3B/dgiwgT8PdXi/cfJJz7OQj3" +
  "H4sFgPd3+1b3Pfutiwj7qYv7aPs6i/uGCIv7UfcY+w73gkUI90RYBRPo909U9w9Hi/spCIv7Rfsz+wr7cYsI+1qL+zHqfPdGCPsl" +
  "iwWb+4T3Vvs298WLCA7RoHYcBVP3EwH42fciA/cAHAVTFfhtiwWLHPqtBfciiwWLHAVTBfhriwWL9xMF/tKLBQ73p3T3GBwFZXcB" +
  "90/3Ivnl9yID+YZ0Fffki/d693OL98YIi/psBfsiiwWL/mIFi/t/+zz7QPuUiwj7lIv7PfdAi/d/CIv6YgX7IosFi/5sBYv7xfd6" +
  "+3T35YsIDvendPcYHAVldwH3T/ci+eX3IgP5hnQV9+SL93r3c4v3xgiL+mwF+yKLBYv+YgWL+3/7PPtA+5SLCPuUi/s990CL938I" +
  "i/piBfsiiwWL/mwFi/vF93r7dPfliwhWHAaBFfcGiwX7Jfe0BfsuiwUO96d09xgcBWV3AfdP9yL55fciA/mGdBX35Iv3evdzi/fG" +
  "CIv6bAX7IosFi/5iBYv7f/s8+0D7lIsI+5SL+z33QIv3fwiL+mIF+yKLBYv+bAWL+8X3evt09+WLCE4cBoEV9waLBfdN97QF+y6L" +
  "BQ73p3T3GBwFZXf3TPeqNeES90/3Ivnl9yIT7PmGdBX35Iv3evdzi/fGCIv6bAX7IosFi/5iBYv7f/s8+0D7lIsI+5SL+z33QIv3" +
  "fwiL+mIF+yKLBYv+bAWL+8X3evt09+WLCPs9HAaNFRPc9z33VAUT7Pc7+1QF9x6LBYuTBRPc+4v3ogX7CosFE+z7ifuiBYuDBQ73" +
  "p3T3GBwFZXf3d/dRAfdP9yL3D/dR93b3UfcO9yID+YZ0Fffki/d693OL98YIi/psBfsiiwWL/mIFi/t/+zz7QPuUiwj7lIv7PfdA" +
  "i/d/CIv6YgX7IosFi/5sBYv7xfd6+3T35YsI92QcBrgVv4u1tou/CIu/YbVXiwhWi2Fhi1cIi1e1YMCLCPwzixW/i7W2i78Ii79h" +
  "tVeLCFaLYWGLVwiLV7VgwIsIDvcni/cILHYcBdJ3EsQcBPETcPj0ixX3O4sF+LccBdIF+yuLBfvw/mIFE7BpLWD7E1X7RwhV90Nf" +
  "9xdp6Qj79vpiBfspiwUO+X+L9xT7FPcY+wN2HAU99ymLdxLEHAdKEyz4aIsV9z+LBfej+nkFEzSp9wSj9qT3EQik+xem+wKmJAj3" +
  "o/55Bfc/iwX4MRwF0gX7J4sF+5z+cQUTTGz7C237DnD7FAhw9xRu9w5r9wsI+5v6cQX7O4sF+5z+cQUTjGv7DW77D3D7FQhw9xVu" +
  "9w9s9w0I+536cQX7JYsFDvcPoHYcBdJ3AcccBNMDx4sV9zeLBfe6+DUF0O60yr7kCL4vs07QKQj3uPw1Bfc5iwX8qfmRBfiR+WkF" +
  "+zaLBfuW/AIFPvsDYUxWKghV7WLIPvcECPuS+AIF+zqLBfiR/W0FDvcYoHYcBdJ3Afj39yID+PeLFfciiwWL+RYF+L755AX7OIsF" +
  "+9D8ewVXOl5DXCoIXepf01XeCPvR+HsF+zmLBfi+/eQFDvcYoHYcBdJ3Afj39yID+PeLFfciiwWL+RYF+L755AX7OIsF+9D8ewVX" +
  "Ol5DXCoIXepf01XeCPvR+HsF+zmLBfi+/eQFlfp8FfcGiwX3Tfe0BfsuiwUOtIv3ExwE0/cUAfcb+oID9x6LFfp/iwWL9xMF/LeL" +
  "BSiLKYsohwi/0r7Tu9MI+UH6qQWL9gX+e4sFi/sUBfitiwXvi/CL8I8IWUZZRF1GCP1G/rAFDiBy9w1AdvqI9w0S7Pcc+N73G/sZ" +
  "9xkTtPhlchX3Sov3B+688giViwUTdIv7RQUTePcZiwWL+YsFi/e8+3XZ+0OLCPtCi/tERED7SQj3Fl8Fsuju3fc0iwj3O4vqMIv7" +
  "KgiLcQWLNiCJ+011CPuQbPtGRIv7cQgTtIv7bfc5+w33X4sIE7if9w0V+yWLINiL9xoIi/cY9wDF90+iCOSW9zefsrAIi/szBYv7" +
  "SvsX+yv7X4sIDiBy9w1AdvqI9w0S7Pcc+N73G/sZ9xkTtPhlchX3Sov3B+688giViwUTdIv7RQUTePcZiwWL+YsFi/e8+3XZ+0OL" +
  "CPtCi/tERED7SQj3Fl8Fsuju3fc0iwj3O4vqMIv7KgiLcQWLNiCJ+011CPuQbPtGRIv7cQgTtIv7bfc5+w33X4sIE7if9w0V+yWL" +
  "INiL9xoIi/cY9wDF90+iCOSW9zefsrAIi/szBYv7SvsX+yv7X4sIjRwElhX3BYsF9033tAX7LosFDiBy9w1AdvqI9w33KfeqNeES" +
  "7Pcc+N73G/sZ9xkTrfhlchX3Sov3B+688giViwUTbYv7RQUTbvcZiwWL+YsFi/e8+3XZ+0OLCPtCi/tERED7SQj3Fl8Fsuju3fc0" +
  "iwj3O4vqMIv7KgiLcQWLNiCJ+011CPuQbPtGRIv7cQgTrYv7bfc5+w33X4sIE7af9w0V+yWLINiL9xoIi/cY9wDF90+iCOSW9zef" +
  "srAIi/szBYv7SvsX+yv7X4sIIBwEohUTbvc991QFE3b3O/tUBfceiwWLkwUTbvuK96IF+wqLBRN2+4r7ogWLgwUOIHL3DUB2+oj3" +
  "DfdU91ES7Pccl/dR93b3Umz3G/sZ9xkTuID4ZXIV90qL9wfuvPIIlYsFE3iAi/tFBRN5APcZiwWL+YsFi/e8+3XZ+0OLCPtCi/tE" +
  "RED7SQj3Fl8Fsuju3fc0iwj3O4vqMIv7KgiLcQWLNiCJ+011CPuQbPtGRIv7cQgTuICL+233OfsN91+LCBO5AJ/3DRX7JYsg2Iv3" +
  "GgiL9xj3AMX3T6II5Jb3N5+ysAiL+zMFi/tK+xf7K/tfiwgTfgD3ohwEzRW/i7a2i78Ii79gtVeLCFeLYGGLVwiLV7Zgv4sI/DOL" +
  "Fb+LtbaLvwiLv2G1V4sIVothYYtXCItXtWDAiwgOIHL3DUB2+oj3DRLs9xz43vcb+xn3GRO0+GVyFfdKi/cH7rzyCJWLBRN0i/tF" +
  "BRN49xmLBYv5iwWL97z7ddn7Q4sI+0KL+0REQPtJCPcWXwWy6O7d9zSLCPc7i+owi/sqCItxBYs2IIn7TXUI+5Bs+0ZEi/txCBO0" +
  "i/tt9zn7DfdfiwgTuJ/3DRX7JYsg2Iv3GgiL9xj3AMX3T6II5Jb3N5+ysAiL+zMFi/tK+xf7K/tfiwiUHASWFfcGiwX7JPe0Bfsu" +
  "iwUOIHL3DUB2+oj3Ddnu94vuEuz3HN/294v2tPcb+xn3GRO/QPhlchX3Sov3B+688giViwUTf0CL+0UFE3+A9xmLBYv5iwWL97z7" +
  "ddn7Q4sI+0KL+0REQPtJCPcWXwWy6O7d9zSLCPc7i+owi/sqCItxBYs2IIn7TXUI+5Bs+0ZEi/txCBO/QIv7bfc5+w33X4sIE7+A" +
  "n/cNFfsliyDYi/caCIv3GPcAxfdPogjklvc3n7KwCIv7MwWL+0r7F/sr+1+LCMn67xX3E4vz7ov3EAiL9w8j7vsTiwj7E4skKIv7" +
  "DwiL+xDyKPcTiwiL7hVHi1TCi9AIi8/Cws+LCNCLwlSLRwiLRlRURosIDiBy9w1AdvqI9w33UO+G8IV3Euz3HKfu+F/3G/sZ9xkT" +
  "tkD4ZXIV90qL9wfuvPIIlYsFE3ZAi/tFBRN2gPcZiwWL+YsFi/e8+3XZ+0OLCPtCi/tERED7SQj3Fl8Fsuju3fc0iwj3O4vqMIv7" +
  "KgiLcQWLNiCJ+011CPuQbPtGRIv7cQgTtkCL+233OfsN91+LCBO2gJ/3DRX7JYsg2Iv3GgiL9xj3AMX3T6II5Jb3N5+ysAiL+zMF" +
  "i/tK+xf7K/tfiwj3VRwEyRXli8XVk/cICCmLBYFLdHFiiwhDi1Dr+wOLCBNrgCeLVTuG+wMI7osFjryltLiLCBO2gMyL1izziwgO" +
  "+Rly9w37DPcO+Dj3CfgM9w77DfcNEuz3HPjc9w/5R/cfE7f4ZXIV91qL9zz3Brz3MQgTd9H7N/cwIPdjiwj3eIv3KvcQv/chCPsW" +
  "sgVhKSc3+zKLCPtzi/sk9zqF95II+dKLBYvGBYv4EPt690T7iYsI+z+L+xkyP/shCFL3Pvswx/soiwj7Qov7RERA+0kI9xZfBRNv" +
  "sujv3fcziwj3O4voL4v7KQiL+xwF+4qLBfuLi/t3Nov7hAgTt4v7avc5+w33X4sI+G/5KBWY92L3IPc+916LCPdbi/ca+zaO+2oI" +
  "/cL7CRWLMgWL+0z7Dvsp+2aLCPsniyLYi/cXCIv3Jfcj0PdYiwgOjHP3Dz12+ob3D/f5dxL3P/cY+xj3Gvsa9xz5OPcdE7P5KXMV" +
  "96aL9033fIv38AiL9+37Tvd8+6WLCPthiy37FF8lCICLBYv43wX7HIsFE3OLHPouBRN59xiLBYv3ZQWaiwUTs7cj7PsV916LCHn3" +
  "DxUTtftqi/sQ91OL958Ii/ee9w73T/dsiwj3cIv3DPtZi/uUCBOzi/uV+w77XftuiwgOjHP3D/oj9w/3+XcS9z/3Gvsa9xz5OPcd" +
  "E+z5KXMV96aL9033fIv38AiL9+37Tvd8+6WLCPthiy37FF8lCICLBYv43wX7HIsFixz4jAX3HIsFi/kHBZaLBbcj7PsV916LCHn3" +
  "DxUT9Ptqi/sQ91OL958Ii/ee9w73T/dsiwj3cIv3DPtZi/uUCBPsi/uV+w77XftuiwgONHb3Dvoh9w8B9wX3HQP483YV93mL9zP3" +
  "LLb3Hgj7FLMFcjUj+w77QosI+3iL+xX3YIv3jQiL94/3Ffdh93iLCPc/i/H7C6Q4CPcVswVf9x37Mfco+3aLCPu3i/tf+4CL++sI" +
  "i/vo91/7f/e3iwgONPw24Pc22tP3Dfoh9w8B9wX3Hfhu8wP4ivw2FfcEiwX3JIvRwov3AwiL802/+xOPCJLTBfdkm/ck9yOz9xYI" +
  "+xSzBXI1I/sO+0KLCPt4i/sV92CL940Ii/eP9xX3Yfd4iwj3P4vx+wukOAj3FbMFX/cd+zH3KPt2iwj7t4v7X/uAi/vrCIv71fdK" +
  "+3n3nnQIc/ssBdWLBduLrHKLUwiLVGlxPosI+wOLBQ6Mc/cPPXb6hvcP9/l3EvcF9x35OPcb+xr3GvsX9xcTufjPcxX3Xovs9xW4" +
  "8wiaiwUTeYv7ZQUTfPcXiwWLHAXSBfsbiwWL/N8FgIsFX/Et9xT7YYsI+6WL+077fIv77QgTuYv78PdN+3z3pYsIE7qd9w8V+26L" +
  "+w33XYv3lQiL95T3DPdZ92+LCPdsi/cO+0+L+54Ii/uf+w/7U/triwgOXnP3Dvg49wn4DPcOAfcF9x35SPcdA/kEcxX3dYv3LPcO" +
  "vvchCPsVtAViKSc3+zGLCPt2i/sj9zqF95II+dGLBYvGBYv4EPt790T7iYsI+7iL+1r7h4v75giL++f3WvuB982LCPwK+ScVl/di" +
  "9x/3Pvdeiwj3XIv3EfszmfttCA5ec/cO+Dj3CfgM9w73VPdRAfcF9x2591L3dvdRtPcdA/kEcxX3dYv3LPcOvvchCPsVtAViKSc3" +
  "+zGLCPt2i/sj9zqF95II+dGLBYvGBYv4EPt790T7iYsI+7iL+1r7h4v75giL++f3WvuB982LCPwK+ScVl/di9x/3Pvdeiwj3XIv3" +
  "EfszmfttCPy7+UYVv4u2tou/CIu/YLVXiwhXi2Bhi1cIi1e2YL+LCPg0ixW/i7W2i78Ii79htVeLCFaLYWGLVwiLV7VgwIsIDl5z" +
  "9w74OPcJ+Az3DgH3Bfcd+Uj3HQP5BHMV93WL9yz3Dr73IQj7FbQFYiknN/sxiwj7dov7I/c6hfeSCPnRiwWLxgWL+BD7e/dE+4mL" +
  "CPu4i/ta+4eL++YIi/vn91r7gffNiwj8CvknFZf3Yvcf9z73XosI91yL9xH7M5n7bQj8IfkPFfcGiwX7JPe0BfsuiwUOXnP3Dvg4" +
  "9wn4DPcOAfcF9x35SPcdA/kEcxX3dYv3LPcOvvchCPsVtAViKSc3+zGLCPt2i/sj9zqF95II+dGLBYvGBYv4EPt790T7iYsI+7iL" +
  "+1r7h4v75giL++f3WvuB982LCPwK+ScVl/di9x/3Pvdeiwj3XIv3EfszmfttCPwo+Q8V9wWLBfdN97QF+y6LBQ5ec/cO+Dj3CfgM" +
  "9w73KfeqNeES9wX3HflI9x0T9vkEcxX3dYv3LPcOvvchCPsVtAViKSc3+zGLCPt2i/sj9zqF95II+dGLBYvGBYv4EPt790T7iYsI" +
  "+7iL+1r7h4v75giL++f3WvuB982LCPwK+ScVl/di9x/3Pvdeiwj3XIv3EfszmfttCPyU+RsVE+73PPdUBRP29zz7VAX3HosFi5MF" +
  "E+77i/eiBfsKiwUT9vuJ+6IFi4MFDvyioHb6fPcK9873EwH3gPcbA/kP+vIV+5yLBYv3GQWL9wjHzPcDiwi4i6iCoIQIsfcJBXCX" +
  "WplEiwj7L4v7HSiL+0oIi/s0BftviwWL+woF92+LBYv+fAX3G4sFi/p8BfeciwUOjfxO9wz34vcO+gD3D3x3EvcF9x35Ofcc+xr3" +
  "GvsY9xgT7Pjr/E4V96CL91j3Fov3sQgT3IscBHkFE9n7GIsFi/trBX2LBRPsXvEt9xT7YIsI+6aL+0/7e4v76QiL++v3VPti956L" +
  "CPdbi+73Bbj0CJiLBYv7jwWL+2L7Fyz7WYsI+0+LMONb4gj7BEcFzPsY9yUs93iLCBPqg/jUFftui/sP90SL95IIi/eN9wz3Wfdx" +
  "iwj3bYv3DftPi/uXCIv7n/sR+zf7aYsIDnGgdvqF9xD3+XcB9z/3HPjk9xwD98f5TRWL91T3GPcM90WLCPdAi/cD+wWL+0sIi/1d" +
  "BfcciwWL+WcFi/ed+zD3Jft3iwj7Kov7EkxG+ykIi/jNBfsciwWLHPouBfcciwUO/Yagdvryd/d391IS9yD3W/s89xwT6Pc/ixX3" +
  "HIsFi/ryBfsciwUT8M/3YxXCi7i1i8AIi8BetVSLCFWLXmGLVgiLVrhhwYsIDv2GoHb68ncB9z/3HAP3P4sV9xyLBYv68gX7HIsF" +
  "Dv2GoHb68nf3d/dRAUz3Ubj3HLj3UgP3P4sV9xyLBYv68gX7HIsF96j3YxW/i7a2i78Ii79gtVeLCFeLYGGLVwiLV7Zgv4sI/DOL" +
  "Fb+LtbaLvwiLv2G1V4sIVothYYtXCItXtWDAiwgO+6igdvryd/d391ESjvdRdvcc0PdS3vccaPdRE+r5HYsV9xyLBYv68gX7HIsF" +
  "/HL+8hX3HIsFi/ryBfsciwUT9fk292MVv4u1tou/CIu/YbVXiwhWi2Fhi1cIi1e1YMCLCPwKixW/i7a2i78Ii79gtVeLCFeLYGGL" +
  "VwiLV7Zgv4sI/AmLFb+LtbaLvwiLv2G1V4sIVothYYtXCItXtWDAiwgO/YagdvrydwH3P/ccA/c/ixX3HIsFi/ryBfsciwWa9ywV" +
  "9waLBfsk97QF+y6LBQ79hqB2+vJ3Afc/9xwD9z+LFfcciwWL+vIF+xyLBZP3LBX3BYsF9033tAX7LosFDv2GoHb68nf3TPeqNeES" +
  "9z/3HBPY9z+LFfcciwWL+vIF+xyLBRPoJvc4FRPY9z33VAUT6Pc7+1QF9x6LBYuTBRPY+4r3ogX7CosFE+j7ivuiBYuDBQ79hPw2" +
  "9xIcBYJ393f3UhL3Ivdb+zz3HBPI90H68hWLHPs3BYv7CktIIYsIb4sFi/sSBamLBfdSi/cG9wiL91cIixwEyQUT8Ef3YxXCi7i1" +
  "i8AIi8BetVSLCFWLXmGLVgiLVrhhwYsIDvsqoHb68nf4HHcB9z/3HAP3P4sV9xyLBYv4QQX3E/cMBfhE/LkF90KLBfyM+REF+G/4" +
  "dQX7P4sF/Jn8oAV7iwWL+hQF+xyLBQ79hqB2HAXSdwH3P/ccA/fHHAXSFfsciwWLHPouBfcciwUO/MWgdhwF0ncB9z/3HPcU92sD" +
  "98ccBdIV+xyLBYsc+i4F9xyLBfd/+REVx4u7u4vHCIvHW7tPiwhQi1tbi08Ii0+7W8aLCA74v6B2+oj3EXh3Evc/9xz4m/cb+Jv3" +
  "HBQcE9z3P4sV9xyLBYv5YwWL9033E/cA9yqLCPcii+8ri/svCIv9jQX3G4sFi/l1BYv3OvcC9wH3NYsI9yCL9wA4i/tICIv9gQX3" +
  "HIsFi/mFBYv3j/sp9xn7W4sI+zaL+xwyVvsoCGT3JSHn+ymLCPsZi/sWQ1P7LggTvIr3YwX7GIsFDnCgdvqF9xB8dxL3P/8Ag4AA" +
  "//98gAD3HPjk9xsTzPfH+U0Vi/dU9xj3DPdFiwj3QIv3A/sFi/tLCIv9XQX3G4sFi/lnBYv3nfsv9yX7d4sIE9T7LYv7FElH+y8I" +
  "E7SK92IFE6z7F4sFi/7yBfcciwUOcKB2+oX3EHx393PvhvCFdxL3P/8Ag4AA//98gAD3HJXu+Hf3GxPVQPfH+U0Vi/dU9xj3DPdF" +
  "iwj3QIv3A/sFi/tLCIv9XQX3G4sFi/lnBYv3nfsv9yX7d4sIE9ZA+y2L+xRJR/svCBO2QIr3YgUTtUD7F4sFi/7yBfcciwX4PxwF" +
  "KRXli8XVk/cICCmLBYFLdHFiiwhDi1Dr+wOLCBPJwCeLVTuG+wMI7osFjryltLiLCBO1QMyL1izziwgOeXP3D/oj9w8B9wX3Hflf" +
  "9xwD+PNzFfe3i/df94GL9+gIi/fr+2D3gfu2iwj7t4v7X/uBi/vrCIv76Pdf+4H3t4sIi/cPFft4i/sV92KL94wIi/eN9xX3ZPd4" +
  "iwj3eYv3Fftki/uNCIv7jPsV+2L7eYsIDnlz9w/6I/cP91T3UQH3BfcdwfdS93b3UcP3HAP483MV97eL91/3gYv36AiL9+v7YPeB" +
  "+7aLCPu3i/tf+4GL++sIi/vo91/7gfe3iwiL9w8V+3iL+xX3Yov3jAiL9433Ffdk93iLCPd5i/cV+2SL+40Ii/uM+xX7Yvt5iwj7" +
  "ZBwEyhW/i7a2i78Ii79gtVeLCFeLYGGLVwiLV7Zgv4sI+DSLFb+LtbaLvwiLv2G1V4sIVothYYtXCItXtWDAiwgOeXP3D/oj9w/3" +
  "UO+G8IV3EvcF9x3R7vi29xwT7fjzcxX3t4v3X/eBi/foCIv36/tg94H7tosI+7eL+1/7gYv76wiL++j3X/uB97eLCIv3DxX7eIv7" +
  "Ffdii/eMCIv3jfcV92T3eIsI93mL9xX7ZIv7jQiL+4z7Ffti+3mLCPcWHATGFeaLxNWT9wgIKosFgUt0cWKLCEOLT+v7A4sIE9co" +
  "i1Q7hvsDCO6LBY+8pLS4iwgT7cyL1yzyiwgOeXT3Dvok9w4B9wX3Hflf9xwD+PN0Ffe3i/df94GL9+gIi/csY/cXRe4I9w/3KAU4" +
  "0AX7BfsbBTnVILT7DosI+7eL+1/7gIv76wiL+yix+xXPKQj7C/skBd5GBfcA9xYF3j/3AWD3EIsIi/cOFSuLPbBQxwj4o/kNBbU+" +
  "oSuLJQiL+4z7Fftj+3mLCPu991AVZNd254vuCIv3jfcV92T3eIsI6IvYaMVRCA55c/cP+iP3DwH3Bfcd+V/3HAP483MV97eL91/3" +
  "gYv36AiL9+v7YPeB+7aLCPu3i/tf+4GL++sIi/vo91/7gfe3iwiL9w8V+3iL+xX3Yov3jAiL9433Ffdk93iLCPd5i/cV+2SL+40I" +
  "i/uM+xX7Yvt5iwhVHASTFfcGiwX7JPe0BfsuiwUOeXP3D/oj9w8B9wX3Hflf9xwD+PNzFfe3i/df94GL9+gIi/fr+2D3gfu2iwj7" +
  "t4v7X/uBi/vrCIv76Pdf+4H3t4sIi/cPFft4i/sV92KL94wIi/eN9xX3ZPd4iwj3eYv3Fftki/uNCIv7jPsV+2L7eYsIThwEkxX3" +
  "BYsF9033tAX7LosFDnlz9w/6I/cP9yn3qjXhEvcF9x35X/ccE+z483MV97eL91/3gYv36AiL9+v7YPeB+7aLCPu3i/tf+4GL++sI" +
  "i/vo91/7gfe3iwiL9w8V+3iL+xX3Yov3jAiL9433Ffdk93iLCPd5i/cV+2SL+40Ii/uM+xX7Yvt5iwj7PRwEnxUT3Pc891QFE+z3" +
  "PPtUBfceiwWLkwUT3PuL96IF+wqLBRPs+4n7ogWLgwUO+cVz9w77DvcP+Df3CfgL9w/7DvcOEvcF9x35X/cn+Uj3HRO3+PNzFfdW" +
  "i/cv9N33Pwjc+z/3MiL3ZYsI93WL9yz3Dr73IQj7FbQFYiknN/sxiwj7dov7I/c6hfeSCPnRiwWLxgWL+BD7e/dE+4mLCPtWi/ss" +
  "IDr7Pwg590D7L/X7VosI+7eL+1/7gYv76wiL++j3X/uB97eLCBN3i/cPFft4i/sV92KL94wIi/eN9xX3ZPd4iwj3eYv3Fftki/uN" +
  "CIv7jPsV+2L7eYsI+I34rBUTr5f3Yvcf9z73XosI91yL9xH7M5n7bQgOjHP3D/oj9w98dxL3P/cY+xj3Gvsa9xz5OPcdE8b3P/w2" +
  "FfcciwWL+QcFlosFtyPs+xX3XosI96aL9033fIv38AiL9+37Tvd8+6WLCBPS+2GLLfsUXyUIfIsFE7KL92sFE6b7GIsF+Gz+jxUT" +
  "yvtqi/sQ91OL958Ii/ee9w73T/dsiwj3cIv3DPtZi/uUCBOmi/uV+w77XftuiwgOjHP3D/oj9w98dxL3Bfcd+Tj3G/sa9xr7F/cX" +
  "E9j6ufw2FRO4ixwGAAUTsvsXiwWL+2sFfIsFE9hf8S33FPthiwj7pYv7Tvt8i/vtCIv78PdN+3z3pYsI916L7PcVuPMIlosFi/0H" +
  "BRPU++X4mRX7bov7Dfddi/eVCIv3lPcM91n3b4sI92yL9w77T4v7ngiL+5/7D/tT+2uLCA78hKB2+n73F3x3Evc/9xj7GPccE8j3" +
  "P4sV9xyLBYv5YQWL9zn3EvcM90GLCK+LrYaViQiL9xwFeYxujHWLCBPQ+x+L+wxAXvsGCIGLBROwi/dCBROo+xiLBQ77Q3P3Dfoq" +
  "9woB9y73HfiW9yAD+KNzFfeLi/c/9x2L91MIi/coLu/7UrkI+z+0BfserE3Gi+kIi/cD9tr3KIsI9yeL1j+uJQj3EKsFV/c1+wvy" +
  "+2eLCPt2i/s5+xWL+08Ii/sr6if3VF0I90pfBfcNbshOizEIi/sF+wM1+z2LCPsoiynMa/cbCPsWbAWz+1D3KiX3cIsIDo2L9xP4" +
  "zvcT+MP3ExL3Wfcd+Lv3HVT3HRP091mLFfcdiwWL+vQFi/cz9wTz9zmLCBP49z+L8vsDi/sxCIv7NvsB+xX7RYsIR4sFi/sTBeiL" +
  "BRP092eL9xj7DIv7QgiL+zf7CvsF+0iLCPskiwWL+xMF9ySLBfeai/dB9zuL938Ii/dh+xn3I/taowiLlQUT+PcvvOn3Eov3QwiL" +
  "9337Qfcj+4WLCPuJi/s6+yiL+4QIDv0BgPcOJnb6h/cKEvdL9xwTcPi5+vIV+3qLBYv3ngX7HIsFi/ueBfs6iwWL+woF9zqLBYv9" +
  "fQWL+0L2I/dGlwiujLGRqJQIE7Bv9wkFc4ZthniKCCWBW7+L9wMIi/l0Bfd6iwUOcXz3EDN2+vJ3Evc/9xz45Pcc+xj3GBO4+L58" +
  "FRO09yqL9xbL0PcyCBN0i/tjBRN49xiLBYv68gX7HIsFi/1NBRO4i/tU+xn7DPtEiwj7QIv7A/cFi/dLCIv5XQX7HIsFi/1nBYv7" +
  "nfcw+yX3d4sIDnF89xAzdvryd/d391ES9z/3HIT3Uvd291GF9xz7GPcYE7kA+L58FRO4gPcqi/cWy9D3MggTeICL+2MFE3kA9xiL" +
  "BYv68gX7HIsFi/1NBRO5AIv7VPsZ+wz7RIsI+0CL+wP3BYv3SwiL+V0F+xyLBYv9ZwWL+533MPsl93eLCBO2APszHAU8Fb+LtraL" +
  "vwiLv2C1V4sIV4tgYYtXCItXtmC/iwj4NIsVv4u1tou/CIu/YbVXiwhWi2Fhi1cIi1e1YMCLCA5re/cNIvcL+nt3Evc/9xz45Pcc" +
  "E7j3P/w2FfcciwWL+NsFzPsd9xpf7osI74v3HrnL9yMIE3ie+wfcUfchiwiriwWL9wsFcIsFNYtrqovgCIv6BwX7HIsFi/1SBRO4" +
  "i/tf+xH7APs9iwj7PIv7FvaL92AIi/lSBfsciwUOcXz3EDN2+vJ3Evc/9xz45Pcc+xj3GBO4+L58FRO09yqL9xbL0PcyCBN0i/tj" +
  "BRN49xiLBYv68gX7HIsFi/1NBRO4i/tU+xn7DPtEiwj7QIv7A/cFi/dLCIv5XQX7HIsFi/1nBYv7nfcw+yX3d4sIhhwFBRX3BosF" +
  "+yT3tAX7LosFDnF89xAzdvrydxL3P/cc+OT3HPsY9xgTuPi+fBUTtPcqi/cWy9D3MggTdIv7YwUTePcYiwWL+vIF+xyLBYv9TQUT" +
  "uIv7VPsZ+wz7RIsI+0CL+wP3BYv3SwiL+V0F+xyLBYv9ZwWL+533MPsl93eLCH8cBQUV9wWLBfdN97QF+y6LBQ5xfPcQM3b68nf3" +
  "TPeqNeES9z/3HPjk9xz7GPcYE674vnwVE633Kov3FsvQ9zIIE22L+2MFE273GIsFi/ryBfsciwWL/U0FE66L+1T7GfsM+0SLCPtA" +
  "i/sD9wWL90sIi/ldBfsciwWL/WcFi/ud9zD7Jfd3iwgTtvsMHAURFROu9zz3VAUTtvc8+1QF9x6LBYuTBROu+4v3ogX7CosFE7b7" +
  "ifuiBYuDBQ4ui/cLKXb68ncS0Pp8E3D4hIsV9yaLBfg/+vIF+yeLBfuW/VMFE7BmKG8nbioIbexv72buCPuW+VMF+yiLBQ74SYv3" +
  "Ifsh9yL7DXb6Wvcsi3cS1xwF7RMs+C+LFfchiwX3U/kFBRM0qvaq9wip9woIqfsLqfsFq/sBCPdT/QUF9yCLBffj+vIF+yOLBfs/" +
  "/O4FE0xs+wJr+wxr+yQIa/clavcNbfcACPtH+O4F+yiLBftI/O4FE4xr+wNr+w5q+yIIa/cnavcObvUI+0D47gX7I4sFDvsloHb6" +
  "8ncByvpUA8qLFfcyiwX3Xfe2BbvSrsywyQixTbBKu0QI91z7tgX3MosF/CX4ywX4E/i7BfswiwX7QfuPBVc/ZkVjSQhizWPRWNcI" +
  "+z/3jwX7M4sF+BH8tQUOLvw+9w4cBY53AdD6fAP3HvwnFaZ/uoDCiwj3Iovv2sv3OQj4hBwFFAX7J4sF+5f9UwVmJ24nbioIb+xv" +
  "72bvCPuW+VMF+yiLBfhB/vsFX/sOBVL7NDRm+wuxCHuQBQ4u/D73DhwFjnf3d/dRAfef91H3dvdSA/ce/CcVpn+6gMKLCPcii+/a" +
  "y/c5CPiEHAUUBfsniwX7l/1TBWYnbiduKghv7G/vZu8I+5b5UwX7KIsF+EH++wVf+w4FUvs0NGb7C7EIe5AF+O4cBkoVv4u2tou/" +
  "CIu/YLVXiwhXi2Bhi1cIi1e2YL+LCPwzixW/i7W2i78Ii79htVeLCFaLYWGLVwiLV7VgwIsIDi78PvcOHAWOdwHQ+nwD9x78JxWm" +
  "f7qAwosI9yKL79rL9zkI+IQcBRQF+yeLBfuX/VMFZiduJ24qCG/sb+9m7wj7lvlTBfsoiwX4Qf77BV/7DgVS+zQ0ZvsLsQh7kAX3" +
  "4hwGExX3BYsF9033tAX7LosFDvsNi/cT+fT3ExL3HfdO+Fv3QRPw9x2LFfnaiwWL9xMF/SCLBYuUBfkI+fsFi/cDBf2niwWL+xMF" +
  "+PqLBYuCBf0V/gEFDrKgdvfl9xL41vcS99d3AfdK9yP5HPcbA/dKHAXSFYsc+i4F9yOLBYv35QX3yIsF98SL9z/3RIv3gwiL94D7" +
  "QfdG+8KMCPvIiwWL99cFi/6XFYv41gX3yIsF922L9w/7BIv7SAiL+0n7DiL7bosIDmtz9w/52/cGAfcF9xz5VvcYA/pfHAWXFWfj" +
  "BfuR+w0FNtUvyC27CFUpBdth0l3JWQj7diAFrjIF96H3FAX3Ivsb4vssvPsjCH6LBUz3AvsF6vs7iwj7k4v7Xvt2i/vLCIv7yvda" +
  "+3n3tosI97KL91z3bIv3+AiL9837Hfeh+1b3Wgj7Lxz7MxX7d4r7EfdWi/dzCIv3evcY91X3cIsI93qL9xD7aYv7bQiL+3r7G/tI" +
  "+2+MCA7Jc/cWHAV6d6F3Evc99x/3uev3yPcf+wv3HxO6+O37YxXriwWL90sF97md90L3Q4v3eAiL94r7au77VMIITp0Fi/jLBRO8" +
  "90B99w0mmvssCPcfiwWB92z7Rfc4+5iaCIv3TwUriwUT2ov7UQX7jHb7TPszi/t1CIv7UfcY+w73gkUIyXkFi/zqBftFmPsb6X33" +
  "OAj7JYsFmvt590T7MfesfAjr9xYVi/jOBZ2GBfdPVPcPR4v7KQiL+zf7G/sF+1V6CCv5dBX7I7X7KtKL9y4Ii/cl9wr3AfdDnQgO" +
  "NKB2HAXSdwH3Bfcd977pA/i4ixXpiwWL9z4F92aa9yX3I7T3Fwj7FLMFdDsv+wP7LXwIi/odBfcqfOT7AKM+CPcVswVh9xX7Ivcg" +
  "+2SZCIv3PQUtiwWL+z8F+5du+0T7dov71AiL+9D3RPt395duCIv3EBX7U6sg91GL93cIi/d59vdS91OrCA77EaB29/319yX1+Zh3" +
  "Afh39yID91McBdIV+zCLBfge/ZgF+6yLBYshBffiiwWL+yUF++KLBYshBffiiwWL+/0F9yKLBYv3/QX34IsFi/UF++CLBYv3JQX3" +
  "4IsFi/UF+6qLBfgf+ZgF+zGLBfv7/XYFg4sFDpWL9xP4xPcI+Nf3ExL/AQyAAPcb//+IgAD/AIaAAP8CPIAA9xQT7PcJixX5jYsF" +
  "9ziL2N2L9zgIi7oF+xSLBYtSBYs9bGw9iwj83osF1LLH0of3CQh+9+EF+I+LBYv3CAUT9PyTiwWC95EFg/dQ9wH3Hvddiwj3M4vy" +
  "KKP7Lgj3FqAFbPdr+zf3JPtziwj7pYv7QftXlfuaCJT7jQX7MIsFi/sIBRPs9zWLBZf75gWR+yRUPfsOiwiJiwUO9yd39xn4O/cG" +
  "91L3BPg99xkB9333IAP6t/pMFf0uiwXF96L3Qfcv93KLCPcZi/cFU+Y0CMP3DQUh8Pscwfsriwj7wov7ePtpSvvtCPsqiwVg+wQF" +
  "90aLBYlsimuLagiLa4xsjWwI+xuLBWD7BgX3VYsFzPvr93j7affCiwj3KYv3Hr7w7AhS9wwFNDz7A1P7GYsI+3GL+0L3LlL3oQj4" +
  "cYsFv/cGBfy2iwWIqYqri6sIi6yMq46qCPkIiwUOrHf3EhwE//cRAfcX9x35bfcdA/kNdxX30Iv3Tfevi/h1CIv4dPtP97L7zosI" +
  "+8+L+0/7sov8dAiL/Hb3Tfuu99GLCIv3EhX7e4v7GveBi/glCIv4Jvca94P3e4sI93mL9xv7gov8JwiL/CX7G/uB+3mLCA78PqB2" +
  "HAVM9xoB+Gn3IAP49RwF0hX7RYsF+9P7gQWL+y4F9+73lQWViwWLHPq0BfcgiwUOpIv3ExwE6vcRAfdF9x347/cbA/c6ixX6OIsF" +
  "i/cTBf1xiwWLlQX4APgpBfeP96nT9w+L9zcIi/d5+0n3RPuQiwj7kov7UPtGi/uMCPcdiwWL90P3C/cS90qLCPdBi/cV+wWL+z0I" +
  "i/shPSP7TPtkCPx9/LYFDpR39xP45/cS+MH3ERL6LPcfMfchE/D5BHcVE+j3rov3YPdIi/eDCIv3UPsI9yD7U7AIi5UFE/D3Mbnu" +
  "9xKL9z4Ii/dq+z33SPubiwj7kYv7W/s2hft8CPceiwWP9zj3I/T3P4sI90WL9wr7BYv7NwiL+z/7HfsC+1OLCDOLBYv7EgXjiwUT" +
  "6Pd8i/cl+w+L+0cIi/s9+yP7EPtgiwj7UIv7JvWD9zYI+yOLBRPwkft991/7NveqiwgOw6B299P3Evnq91OLdxL3F/cx+K33Hvsd" +
  "9x0T2vcX99MVE9z5SosFi/vTBRPa9x6LBYv30wX3WIsFi/cSBftYiwWL+qkF+z6LBf0q/rUF+UuXFfyuiwWLlQUT6vil+eAFlIsF" +
  "Dnp39xP5bvcS+CT3EwH6RfcfA/jxdxX3qov3Xfdli/euCIv3tfte91/7mosI+wGLKGRKUgiDiwXH+IQF+QKLBYv3EwX9e4sFNP1r" +
  "BfcieQXJwPCy8IsI91eL9y37K4v7bQiL+2T7Ifsu+1uLCPs9i/sT9wOD9zEI+x6LBZH7efdN+zr3j4sIDot39xP5ZPcS+EL3ExL3" +
  "F/cb+xv3Nfkz9x4T9PkHdxX3sov3UPdxi/egCIv3rPth92D7jIsI+zWL+yI2RvsZCIGLBYv4Mfce93/3h4sI9z2L8vsFpfsuCPcg" +
  "iwVu9337PPc1+4WLCPvsi/tA++uL/HgIi/yd94r7SveOiwiL9xMVE+z7S4v7HPcpe/dhCHz3Vvct90D3WYsI91SL9yT7Mov7XAgT" +
  "9Iv7Xfsl+zX7U4sIDjWgdhwFU/cTAfoM9yoD92iLFfcpiwX5ORwFTAWL9xoF/jaLBYv7EwX5oIsFi4EFDp939xH48PcL+MH3ERL3" +
  "F/cgM/ce+PT3HjP3IhPy+QV3Ffeyi/dm90OL94EIi/dM+xb3N/s8rAiLkgUT7Pcmte33H4v3NAiL93L7VPc8+46LCPuQi/tS+zyL" +
  "+3IIi/s07fse9yhgCIuEBRPy+0Bp+xL7Nov7TAiL+4H3Y/tD97OLCIv3ERX7Z4v7I/cPi/c/CIv3Rfcs9xn3XosI912L9y37GYv7" +
  "RQiL+z/7JfsP+2WLCBPsi/lnFftCi/sW9wyL9zcIi/c19xP3BfdFiwj3RIv3FPsFi/s1CIv7N/sY+wz7QIsIDot39xP4RPcS+WL3" +
  "ExL3F/cf+TT3M/sa9xoT9PjedxX37Yv3Pvfri/h6CIv4nfuK90X7jI4I+7OO+1H7c4v7nwiL+6z3Yftg946LCPc1i/ci4s/3FwiV" +
  "iwWL/DT7H/t++4aLCPs+iyX3B3H3MAj7IYsFqPuA9zz7NveGiwgT+J75QRX7U4v7JPcyi/dcCIv3W/ck9zX3U4sI90yL9xz7KZz7" +
  "XQiZ+1f7LvtB+1mLCA65d/cMPHYcBWv3CxL3Bfcedfcc+DT3HPcP9xcTtvjOdxX3MIv3KMnm7AgTbvcG+x8F9ziLBftX94QFw9bJ" +
  "9wmQ900I+xeNBYUicC5gPgj7+vhMBfcA3AX3FOvW8Yv3FwiL90T7Gvcc+2KLCPtii/si+x2L+1IIi/sd1iv3CPsgCHyABRO2+0v7" +
  "HPsBJov7QwiL+3b3SvtF96eLCPfP95UVNjT7Bln7EYsI+0iL+xb3CYv3NgiL8b3X9yH1CMe3BaL3RRUTrij3DE7Yi+4Ii/cN5eH3" +
  "EosI9wuL3D2L+wUIiyJBRDlNCA79I3/3a/tWdhwF3ncS90n3a/tH/wCOgAATaPdx+GQV9xqLBZT6lgX7K4sFE3DXHPoiFcaLu7uL" +
  "xggTsIvHW7tQiwhPi1tbi08IE3CLULtbx4sIDv0j+jH3aot3EvdJ92v//02AAP8Aj4AAE1D3afv+FfcsiwWD+pYF+xuLBROgzfeZ" +
  "FceLu7uLxgiLxlu7T4sIUItbW4tQCItQu1vGiwgO+2N/92v7VnYcBXn3DRL3+/dr+0X3HPeL9x4TbPgh+FMV9xyLBYu0BYv3MbnA" +
  "9xjiCPcf5c/yi/cpCIv3cvs79zX7iIsI+3uL+0v7LIX7hgj3IosFkvdE9xPs9ySLCPcti/cMJIv7LwiL+wROPPsARQj7IjBDS4v7" +
  "dwgTdNH8iBXGi7u7i8YIE7SLx1u7UIsIT4tbW4tPCBN0i1C7W8eLCA77Y/wc9w0cBKL3a4t3Evb3Hvdi92v7Q/cdE7T5CPkzFfsd" +
  "iwWLYgWL+zFeVvsYNAj7HzFHJIv7KQiL+3L3O/s194eLCPd8i/dK9yyS94YI+yKLBYT7RPsTKvsliwj7LIv7DPKL9y8Ii/cEyNr3" +
  "ANEI9yLm08uL93cIE7hF+IgVUItbW4tQCBPYi0+7W8aLCMeLu7uLxwgTuIvGW7tPiwgO/Jv7qxwHRAH3dfceA/d1+QEVi/u+3/vK" +
  "9zT7uAj3GYsF+zf35D/3r4v3rQiL97/i9/P3LPfKCPsZiwX7J/ubKvwLi/vWCA78m/urHAdFAffz9x4D9wP7qxX3GosF9zL3teH3" +
  "yov3wgiL99Up+Az7JvebCPsaiwX3LPvL4/vzi/u+CIv7qEH7rvs6++sIDvyb+6v3CRwGWvcJAfeA9xYD94D7qxX364sFi/cJBftp" +
  "iwWLHAZaBfdpiwWL9wkF++uLBQ78m/ur9wkcBln3CgH37/cWA/cb+6sV9+qLBYscB0QF++qLBYv7CgX3aIsFixz5pwX7aIsFDvwQ" +
  "+6v3BvmA9x0B9y33QLn3EgP5YfurFYv3BgX7OItT2Yv3QgiL99EFi/cPZ9/7HK0Ii5cF9xytr96L9w8Ii/fSBYv3Q8TX9zeKCIv3" +
  "CAX7josr+wSL+5AIi/utBYv7KlxP+yGFCG2LBYv7HQWoiwX3IoS6Tov7KwiL+6sFi/uR6/sD946LCA78EPur9wYcBl73CAH39/cS" +
  "ufdAA/cb+6sV946L6/cDi/eRCIv3qwWL9zS/xvc6jAiL9xsFhYsF+zSMV8SL9zMIi/etBYv3kCv3BPuOiwiL+wgF9ziLwz+L+0II" +
  "i/vSBYv7D6849xxpCIt/BfscaGc3i/sOCIv70QWL+0JTPfs4iwgO+Yn8H/cE99P3CfsG9wH5d/cI99b3AxL3F/cS98L3C/ji9w37" +
  "CfcJ9/D3DRPewPqb/B8V9zGL90m59wDGCGT1BThe+zRV+zOLCPx0i/u/986L+HwIi/h498L31vhaiwj4XYv3n/vsi/wQCBO+wIv7" +
  "vUf7MPswiwg0i2bFi/AIi/k3BRPfQPsNiwWL+xkFgosFXN4k0vsdiwj7gIv7Rftii/ugCIv7qfcs+2z3kosI9yyL8t669QiSiwUT" +
  "v0CX+x73CFv3AIsI96aL1feui/eqCIv4TPvS+CH8n4sI/KqL+/T8AYv8uAgT3sCL/MT37vv6+L6LCE74uBX7U4sm90aL92AIi/dT" +
  "9wv3NfdEiwj3S4v3CPsFi/uDCIv7gyH7I/tYiwgO/Jv7TRwHRAH3dfceA/d1+V8Vi/u+3/vK9zT7uAj3GYsF+zf35D/3r4v3rQiL" +
  "97/i9/P3LPfKCPsZiwX7J/ubKvwLi/vWCA78m/tNHAdEAffz9x4D9wP7TRX3GosF9zL3teH3yov3wQiL99Up+Az7JvebCPsaiwX3" +
  "LPvK4/vzi/u/CIv7qEH7rfs6++sIDvyb+033CRwGWvcJAfeA9xYD94D7TRX364sFi/cJBftpiwWLHAZaBfdpiwWL9wkF++uLBQ78" +
  "m/tN9wkcBln3CgH37/cWA/cb+00V9+qLBYscB0QF++qLBYv7CgX3aIsFixz5pwX7aIsFDvwQ+033BvmA9x0B9y33QLn3EgP5YftN" +
  "FYv3BgX7OItT2Yv3QgiL99EFi/cPZ9/7HK0Ii5cF9xytr96L9w8Ii/fSBYv3Q8TX9zeKCIv3CAX7josr+wSL+5AIi/utBYv7KlxP" +
  "+yGFCG2LBYv7HQWoiwX3IoS6Tov7KwiL+6sFi/uR6/sD946LCA78EPtN9wYcBl73CAH39/cSufdAA/cb+00V946L6/cDi/eRCIv3" +
  "qwWL9zS/xvc6jAiL9xsFhYsF+zSMV8SL9zMIi/etBYv3kCv3BPuOiwiL+wgF9ziLwz+L+0IIi/vSBYv7D6849xxpCIt/BfscaGc3" +
  "i/sOCIv70QWL+0JTPfs4iwgO+Yn7PvcE99P3CfsG9wH5d/cI99b3AxL3F/cS98L3C/ji9w37CfcJ9/D3DRPewPqb+z4V9zGL90m5" +
  "9wDGCGT1BThe+zRV+zOLCPx0i/u/986L+HwIi/h498L31vhaiwj4XYv3n/vsi/wQCBO+wIv7vUf7MPswiwg0i2bFi/AIi/k3BRPf" +
  "QPsNiwWL+xkFgosFXN4k0vsdiwj7gIv7Rftii/ugCIv7qfcs+2z3kosI9yyL8t669QiSiwUTv0CX+x73CFv3AIsI96aL1feui/eq" +
  "CIv4TPvS+CH8n4sI/KqL+/T8AYv8uAgT3sCL/MT37vv6+L6LCE74uBX7U4sm90aL92AIi/dT9wv3NfdEiwj3S4v3CPsFi/uDCIv7" +
  "gyH7I/tYiwgOzKB2+ED3CPgl9wj4QXcBsRwEwwP5bYsV9wqLBdH4QAX3gIsFnvcIBfuAiwXM+CUF94KLBZ33CAX7gYsF0vhBBfsI" +
  "iwVE/EEF/CyLBdL4QQX7CIsFRPxBBft/iwV3+wgF94CLBUr8JQX7gosFd/sIBfeDiwVF/EAF9wiLBdH4QAX4K4sF/Bj3CBXM+CUF" +
  "+CyLBUn8JQUO93J39w/6hPcPAfca9w/6N/cTA/lndxX3KYv3HMPy6Qj3HPsgBefpBfsi9yMF1fS39xeL9yUIi/cpXPcbPfQI9yn3" +
  "LAUv6QX7JfsqBSXk+xi/+yWLCPsji/sWWCYzCPsl9ygFMi0F9yX7KgU8IVz7G4v7KgiL+ya3+xjWIgj7HvshBeQtBfcc9x4F8S73" +
  "GlT3J4sIi/cPFfuWi/tk93WL96wIi/eu92T3cfeWiwj3l4v3Yvtxi/uuCIr7rPtg+3X7mIsIDvyb+3QcBvgBwPjzA/koHAYYFfsT" +
  "iwX8dBz5CAX3E4sFDvzk/HQcCZIB95j3DAP4EBwHshX7DIsFixz2bgX3DIsFDv10HAXSdwH3TPcUA/dM+CEVi/05BfcUiwWL+TkF" +
  "i/rZFfsUiwWL/TYF9xSLBQ78nPt0HAb4AcD48gP4qft0FfcSiwX8dBwG+AX7EosFDvvF+NL3EgH3LfkCA/mb+VAV/QKLBYv7EgX5" +
  "AosFDvtk+NL3EgGL+pQD+pT5UBX+lIsFi/sSBfqUiwUO+cT40vcSAYscCAADHAgA+VAVHPgAiwWL+xIFHAgAiwUOO/fS+LwB98D4" +
  "vAP41PfSFfcsi/cQ9xCL9ywIi/cs+xD3EPssiwj7LIv7EPsQi/ssCIv7LPcQ+xD3LIsIDvvF+T33EgH3LfkCA/mb+bsV/QKLBYv7" +
  "EgX5AosFDvtk+T33EgGL+pQD+pT5uxX+lIsFi/sSBfqUiwUO+cT5PfcSAYscCAADHAgA+bsVHPgAiwWL+xIFHAgAiwUOO/hp+LwB" +
  "98D4vAP41PhpFfcsi/cQ9xCL9ywIi/cs+xD3EPssiwj7LIv7EPsQi/ssCIv7LPcQ+xD3LIsIDv10HAXSdwH3O/eKA/c7+lYV9y6L" +
  "Bef4pAUhiwUO/XQcBdJ3Afc794oD9zv6VhX0iwX3IfikBfsuiwUO/Q8cBdJ3Af8A6YAA9xYD94b6VhX3BYsFnPikBfsniwUO+98c" +
  "BdJ3Af8A6YAA9xb/AK2AAPcWA/i1+lYV9waLBZv4pAX7JosF+7P8pBX3BYsFnPikBfsniwUO/CEcBdJ3Afc7+NwD9zv6VhX3LosF" +
  "5/ikBSGLBfda/KQV9y6LBef4pAUiiwUO/CEcBdJ3Afc7+NwD9zv6VhX0iwX3IfikBfsuiwX3ivykFfWLBfcg+KQF+y6LBQ78Rvvm" +
  "+KQB9xb43QP3FvvmFfWLBfcg+KQF+y6LBfeL/KQV9IsF9yH4pAX7LosFDv2Z++b4pAH3FveKA/cW++YV9YsF9yD4pAX7LosFDv10" +
  "HAXSdwHe94oD9936VhUv+KQF+y6LBfch/KQFDv0i++f4pAH3IfeKA/ch++cV9YsF9yD4pAX7LosFDv0if/ds+1d2EvdJ92wTYPe1" +
  "fxXHi7u7i8cIE6CLx1u7T4sIT4tbW4tPCBNgi0+7W8eLCA74in/3bAH3Sfds9/73bPf+92wDFHD5938Vx4u7u4vHCIvHW7tPiwhP" +
  "i1tbi08Ii0+7W8eLCPzWixXHi7u7i8cIi8dbu0+LCE+LW1uLTwiLT7tbx4sIHASEixXHi7u7i8cIi8dbu0+LCE+LW1uLTwiLT7tb" +
  "x4sIDv0if/ds+1d2EvdJ92wTYPe1fxXHi7u7i8cIE6CLx1u7T4sIT4tbW4tPCBNgi0+7W8eLCIv58RXHi7u7i8cIi8Zbu0+LCE+L" +
  "W1uLUAiLT7tbx4sIDv0i92P3axL3SfdsE8D3tfdjFceLu7uLxgiLx1u7T4sIT4tbW4tPCItQu1vHiwiL+fAVx4u7u4vHCIvHW7tP" +
  "iwhPi1tbi08Ii0+7W8eLCA79DfvnHAV7Afdf92sD9yH75xX1iwX3IPikBfsuiwXY+SgVx4u7u4vHCIvGW7tPiwhQi1tbi1AIi0+7" +
  "W8aLCA79Ivjp92sB90n3bAP3tfjpFceLu7uLxgiLx1u7T4sIT4tbW4tPCItQu1vHiwgO+x33JPpEAe/6IAP4ifckFfcwiwX8H/hs" +
  "Bfgf+GwF+zCLBfwl/GwF+YT8bBX3MIsF/B/4bAX4H/hsBfswiwX8JfxsBQ77Hfck+kQB4vogA/hJ9yQV9zGLBfgl+GwF/CX4bAX7" +
  "MYsF+B/8bAX9ffxsFfcwiwX4JfhsBfwl+GwF+zCLBfgf/GwFDvX69ncB90/3QAP3T/ipFfoT/H4Fi/coBf1n+BYFi5UF+Wf4FgWL" +
  "9ykF/hP8fQUO9fr2dwH6Z/dAAxwEf/ipFYvvBf4T+H0Fi/spBfln/BYFi4EF/Wf8FgWL+ygFDvX3yvcS97n3EgH3kfnVA/eR+W0V" +
  "+dWLBYv3EgX91YsFi/y1FfnViwWL9xIF/dWLBQ71+J73DgH48fcUA/jx9wwV9xSLBYv4JgX4IosFi/cOBfwiiwWL+CUF+xSLBYv8" +
  "JQX8IosFi/sOBfgiiwUO9fcS+iUB92v6IwP6ovcSFePkBfwD+AMF+AP4AwUz5QX8A/wEBfwD+AQFMjEF+AP8AwX8A/wDBeQyBfgD" +
  "+AMFDvX3Bvdn91X3FfdW92cB+Mf3ZwP69/kbFf4eiwWL+xUF+h6LBfxa99cVxYq6uovHCIvEXLtRiwhQi1xbi1IIi0+6XMaMCIv9" +
  "axXFi7q6i8YIi8VculGLCFCLXFyLUQiLULpcxosIDvXo9xP4V/cU99V3Afjx9xQD92r5MxX4G4sFi/vUBfcUiwWL99QF+ByLBYv3" +
  "FAX8HIsFi/fVBfsUiwWL+9UF/BuLBYv9VhX6I4sFi/cTBf4jiwUO9fg/9xHU9xEB90T3Efl09xED90T4WxX3EYkFjvcJzsLliwjJ" +
  "i7RvzlUI5ELPYeuKCPcfi/cX5JP3Xgj7EY8Fg/sATk0yiwhSi2SmScAIL9dFtSmLCPsmi/sYMYj7YQgO9fdi+ssB90/3QAP3T/lM" +
  "FfoT/H4Fi/coBf1n+BYFi5UF+Wf4FwWL9ygF/hP8fQUO9fdi+ssB+mf3QAMcBH/5TBWL7wX+E/h9BYv7KAX5Z/wXBYuBBf1n/BYF" +
  "i/soBQ71+G33Eve59xIB95H51QP3kfhtFfnViwWL9xIF/dWLBYv3uRX51YsFi/cSBf3ViwUO9fk59w4B+PH3FAP48fenFfcUiwWL" +
  "+CYF+CKLBYv3DgX8IosFi/glBfsUiwWL/CUF/CKLBYv7DgX4IosFDvX3tfolAfdr+iMD+qL3tRXj5AX8A/gDBfgD+AQFM+QF/AP8" +
  "BAX8A/gEBTIyBfgD/AQF/AP8AwXkMgX4A/gEBQ7196n3Z/dV9xX3VvdnAfjH92cD+vf5vhX+HosFi/sVBfoeiwX8WvfXFcWKurqL" +
  "xwiLxFy7UYsIUItcW4tSCItPulzGjAiL/WsVxYu6uovGCIvFXLpRiwhQi1xci1EIi1C6XMaLCA7193z3E/hY9xMB+PH3FAP3avm/" +
  "FfgbiwWL+9QF9xSLBYv31AX4HIsFi/cTBfwciwWL99UF+xSLBYv71QX8G4sFi/1WFfojiwWL9xMF/iOLBQ71+Nz3EdT3EQH3RPcR" +
  "+XT3EQP3RPj4FfcRiQWO9wnOwuWLCMmLtG/OVQjkQs9h64oI9x+L9xfkk/deCPsRjwWD+wBOTTKLCFKLZKZJwAgv10W1KYsI+yaL" +
  "+xgxiPthCA71+PH3DQH6H/cUA/of988V9xSLBYv4LwX9sIsFi/sNBfkwiwUO+8/7EvcSAYv6KQP6KYsV/imLBYv7EgX6KYsFDvvP" +
  "HAUh9xYB4vl7A+L5whX3HIsF93v4hwWUiwX3fPyHBfcbiwX7v/kJBfsliwUO+2McBdJ3Afhh8wP4XfkgFfcEiwWD9+UF97P7RQXD" +
  "7QX7vvc0Bfe+9zUFU+0F+7P7RAWT9+UF+wSLBZP75QX7tPdEBVMpBfe++zUF+777NAXDKQX3tPdFBQ7A96r6OgH/AkqAAPcFA/jb" +
  "96oV9wyLBYT4FQX31/tfBcf0Bfvr90gF9+r3SwVO8wX71ftgBZL4FAX7DIsFkvwVBfvW92EFTiMF9+r7SwX76vtIBcYiBffY918F" +
  "Dvci9+73Afgo1fdY1Pdb9wEB8/cC96bq93jz94j3AQP5QvfuFffWi/eY95mL99UIi/fV+5j3mfvWiwj71Yv7mfuZi/vVCIv71feZ" +
  "+5n31YsIi/cBFfuYjPto92eL95kIi/eZ92j3aPeYiwj3mov3Z/toi/uZCIv7mftn+2f7mooI+1r3ZxXqiwWL91UF9yeLBfD7VQX1" +
  "iwX7BvdqBb+ms8KL1AiL9wA0xjmLCPuWiwXq+6EVi/dYBfcaiwW7i7lwi0gIi0leaFmKCA75FHT3F/dg9xX49PcT92L3FwH3PPcX" +
  "9273E/o19xcD+jx0Ffg8i/fs9+yL+DwIi/g8++z37Pw8iwj8PIv77Pvsi/w8CIv8PPfs++z4PIsIi/cXFfv0i/ux97GL9/QIi/f0" +
  "97H3sff0iwj39Iv3sfuxi/v0CIv79Pux+7H79IsI/Df5EBWK+4L3VvtW94OLCPdXi/cq9xev90YI+xuLBW0gLkL7D4sI+zyL+x33" +
  "HIv3OwiL9z33Hfcc9zyLCPcPi/NBqSEI9xuLBWb3Rfs09xb7V4sI+4OL+1b7VYz7gwgO+8D56vcI+Df3CAH3IfcI+Df3BwP4Z/nq" +
  "FfdHi/cl9yWL90gIi/dH+yX3J/tHiwj7SIv7Jvsni/tHCIv7SPcm+yX3SIsIi/cIFfsIiy3oi/cICIv3B+nq9wiLCPcHi+ksi/sH" +
  "CIv7CC0u+weLCA78CPlI9wUp7feK5/dx9wYS9xH3G/sK9xb3xPcYE7r42fmpFRN2j2+Rb5NxCPcaiwV4xIXEi84Ii/fOBYr3TSbm" +
  "+zyLCPtHi/sHK4n7Gwj3Fn8Fjt/HuPKLCOmLt1WL+wAIi1AF+w6LBRO6+26L+wI6ivsnCIv7GuUy9yiLCO+Lz7W9wgiG95oVi/s4" +
  "BWReP2ZHiwgzi162i9IIi9nKwfcXiwgO+/P5SfcE+MT3BQH09xb4LvcXA/T6qRWK+2f3FPsh92WLCPdli/cS9yCL92gIi9sFi/dn" +
  "+xL3Ivtliwj7ZIv7FfshjPtoCPcWixWM9yDT7/cZiwj3GIvSKIz7IQiLOwWL+yREK/sZiwj7GYtD7Ir3IwgObqB2HAVT9xMB+fX3" +
  "IAP59YsV9yCLBYscBdIF/BqLBfvSi/tD+12L+58Ii/uj90P7W/fSiwjfiwWL+b8F9zqLBQ77B/vC9w8cBh73DxL3BvcTa/cY+Er3" +
  "F/sR9xlh9xMT2PoiHASDFYf3ZPsc9yf7aYsI+1+L+yX7G4v7SAiLJbtA1ksIi4YFE+T7E3gx+weK+wgIivst9C73LjII93n7FwX3" +
  "BUnSVoskCIv7ECBJ+xOLCPsoiyXkh/cnCPsZiwWP+3D3NPsf93OLCPdbi/c89Yv3YwiL62bYKdYIi44FE9L3CKHv84/3AwiS9037" +
  "MeojyQj7ePcZBTS+Ls2L8wiL7dfp9yCLCBPY9yWL1CaP+xcIE+Ls/RsVi/sL+xJBMacI+3P3EwX7DNA8yo7zCI73CvHV7nEI94T7" +
  "HQXqU+tFiyYIDv0PHAYz9wYB99z3FwP4XxwGpRX7KosF+2P7DwWL+wwF9273FQWTiwWL/T8F9xeLBQ775Poc9wD45/MB9xT3E/f5" +
  "9xUD9xP6HBX5H4sFi/cABfxmiwWLkQX3U/cuBfdZ9y201YvjCIv3FvsQ6ftLiwj7R4v7EyuL+yAI9xOLBYvZ08H1iwjxi9hYizwI" +
  "i0xeXfsCLQj73vuoBQ777voS9wL3l+z3ivQS+QP3FSP3HhPw+FL6EhUT6Pdai/ci7Iv3GAiL8TvQ+xueCIuQBRPw9wCd1MyL5QiL" +
  "9w/7Duz7SYsI+0aL+x4wifsZCPcUiwWN0t279IsI8ovTWYtFCIs/Nln7BosIT4sFiyoFx4sFE+j3G4vkVYs+CItCOFT7CosI+wKL" +
  "MbmIzQj7GYsFE/CN+xn3JjL3T4sIDvhHi/X46fL41fYS96r3EfkH9wz7DPdC92z3DBP69zeLFfcXiwX6kxwF0gX7F4sFE/b7MBz6" +
  "LhX4qYsFi/UF+/uLBYuTBfch9zEF9zT3R67Li9gIi/cLI+v7KosIE/r7JIv7BDKL+xsI9wyLBYvUwbvZiwjVi8tfi0MIi0piVzkw" +
  "CBP2+5/7uwX9BxwFfhX7MYsF+zn7EAWL+xMF91H3JAWTiwWL/UYF9xGLBQ73z6B29xz1+CP3MPje9hL3qvcR+Gb3FPeE9wz7CvcK" +
  "E/35+fccFRP++ASLBYv7HAUT/fcMiwWL9xwF7YsFi/UFKYsFi/i/BfstiwX74/zFBf1W+4AV9xeLBfqTHAXSBfsXiwX9o4sV+zGL" +
  "Bfs5+xAFi/sTBfdR9yQFk4sFi/1GBfcRiwX52PxXFfuGiwWLlAX3ffgaBZSLBQ74daB29xz1+CP3MPsF9feZ/wBjgAD/APWAAPKC" +
  "dxL3x/damvcNK/cU9/73FPeD9wz7CvcKE9xo+p/3HBUT3HD4A4sFi/scBRPsaPcMiwWL9xwF7osFi/UFKIsFi/i/BfstiwX74vzF" +
  "BRPdaP0c+FQV9zqL9wzri/cUCIvxUtT7A5wIi5MFE9yo3p/AzYvnCIv3AjHy+zGLCPsli/sOOYX7DAj3DIsFj8jXsdKLCNiLvluL" +
  "RwiLP1BUM4wIE91oSYwFiycFzYsF9wOLyFGLPAiLQ0dXMYsIPYtDr4S/CPsSiwWS+wn3Cj73MosIE+toUf1AFfcXiwX6kxwF0gX7" +
  "F4sFvxz7IBX7hYsFi5QF9334GgWTiwUO+UNy8lJ2+K7x92Px+GDxdncS93D3CffS9wn4CvcK99H3ChN7wPiF+eMV90CL8vcXi/c7" +
  "CIvPBYv3Oyb3F/tCiwj7QIsi+xeL+zsIi0cFi/s78vsX90KLCBO7wPoy/fwV90CL8/cYi/c7CIvOBYv3OyX3GPtCiwj7P4sh+xeL" +
  "+zwIi0gFi/s78/sY90GLCBN3wP6opBX3F4sF+pMcBdIF+xeLBRO7wKAc+nwVIYtW4ov3AQiLzgWL9wHC4/OLCPaLvjOL+wEIi0gF" +
  "i/sBVjQiiwgTe8D+Mvn7FSGLVeOL9wAIi88Fi/cAw+Pziwj1i78zi/sACItHBYv7AFUzI4sIDvzsHAT297QB90P3vgP3QxwE9hX3" +
  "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" +
  "0YvUlNGWCDdI+wAyPj8I+7X7tQUOHAXq+T73EgH3lBwI8AMcB2ToFfkg+SAF/SD5IAUyMwX3tvu1Bdg/9wAy30cIRZZClUWLCBz4" +
  "m4sFi/sSBRwHZYsF0YvUlNGWCDdI+wAyPj8I+7b7tAUOHBCk+T73EgH3lBwTqgMcEhrkFfkk+SQF/ST5JAUzMwX4jfyNBRztRYsF" +
  "i/sSBRwSu4sF/I38jAUO+Wb4mPcS92D3EgH3lBwF2AP63uQV+SL5JAX9IvkkBTIzBffp++kF/tqLBYv7EgUcBMSLBfAmBSUkBRz7" +
  "PYsFi/sSBfrYiwX75/voBQ4cBer4mPcS92D3EgH3lBwI8AMcB2DkFfkk+SQF/ST5JAUyMwX36vvpBRz4o4sFi/sSBRwH24sF8SYF" +
  "JCQFHPgmiwWL+xIFHAdbiwX76PvoBQ4cBer5PvcSAfdeHAkmA/nq6BXk5AX7tve0BT7X+wDkN84I0YDUgtGLCBwGEIsF0YvUlNGW" +
  "CDdI+wAyPj8I+7b7tAXkMgX5IPkgBf0g+SAFMjMF97b7tQXYP/cAMt9HCEWWQpVFiwgc+fCLBUWLQoFFgAjfz/cA5NjXCPe297UF" +
  "MuMF/SD9IAUOHAkw+T73EgH3XhwMbAP56ugV5OQF+7b3tAU+1/sA5DfOCNGA1ILRiwgcCVaLBdGL1JTRlgg3SPsAMj4/CPu2+7QF" +
  "5DIF+SD5IAX9IPkgBTIzBfe2+7UF2D/3ADLfRwhFlkKVRYsIHPaqiwVFi0KBRYAI38/3AOTY1wj3tve1BTLjBf0g/SAFDhwF6viY" +
  "9xL3YPcSAfdeHAkmAxwHYOQV+ST5JAX9JPkkBTIzBffq++kFHPoAiwX36vfpBTLjBf0k/SQF+ST9JAXk4gX76PfoBRwF/IsF++j7" +
  "6AUc+tn4ZhUk8gXx8AUcBvyLBfEmBSQkBQ4cCTD4mPcS92D3EgH3XhwMbAMcCqbkFfkk+SQF/ST5JAUyMwX36vvpBRz2uosF9+r3" +
  "6QUy4wX9JP0kBfkk/SQF5OIF++j36AUcCUKLBfvo++gFHPeT+GYVJPIF8fAFHApCiwXxJgUkJAUO95eL9xP4w/cK+MP3EwH3a/ci" +
  "+fX3HgP5I4sV+FWL95T3rIv4aQiL+GL7kPer/D+LCPxmiwWL/UIF+1WLBYv7CgX3VYsFi/1CBfci9xMVi/jDBfhRiwWL9woF/FGL" +
  "BYv4wwX3z4sF9/uL91P7e4v8EwiL/Bn7V/t9/BCLCA4wi/cT+Pn3UvjEdwH3V/cj95P3WwP3V4sV+eeLBYv3EwX9WIsFixwFUwX7" +
  "I4sF+IX9ghXCi7i1i8AIi79etlSLCFWLXmCLVwiLVrhhwYsIDnag+vKg9/OgBh41FWJcjwwJmwwKiwwL9w4K9x8LHATQFQAAAAAB" +
  "AAAABAAALGbXVV8PPPUAAwgAAAAAAOGAU40AAAAA4YBT1/o3/XIUqgjXAAAAAwACAAAAAAAABUABSAVjADkFYwA5BWMAOQVjADkF" +
  "YwA5BWMAOQVjADkH2wA5BTIAxQXTAIMF0wCDBcEAxQTDAMUEwwDFBMMAxQTDAMUEwwDFBLUAxQXzAIMF7ADFAhkAxQIZ/94EMQA+" +
  "AhkAHwIZAMUCGf/bBIkAeAUtAMUEhADFBzQAxQYTAMUGEwDFBhIAgwYSAIMGEgCDBhIAgwYSAIMGEgCDBhIAgwfRAIMFBgDFBhIA" +
  "gwUTAMUFDgCCBRYAbAXjALsF4wC7BeMAuwXjALsF4wC7BWMAOQe7ADkFSwA8BVQAOQVUADkE+QCHBGUAYQRlAGEEZQBhBGUAYQRl" +
  "AGEEZQBhBGUAYQdVAGEE0QCrBNEAqwR5AHEEeQBxBNEAcQSjAHEEowBxBKMAcQSjAHEEowBxAsIAEQTSAHEEtgCrAd4AjAHeAKsB" +
  "3v/BA7wAAwHeAAIB3gCrAd7/vgHg/+cEOgCrAd4AqwKfAKsG+wCrBLUAqwS1AKsEvgBxBL4AcQS+AHEEvgBkBL4AcQS+AHEEvgBx" +
  "CAEAcQTRAKsE0QBxAuAAqwQhAHUE0gDFAmMAEQS2AKsEtgCrBLAAqwS2AKsEtgCrBLYAqwRzAEUGhQBMBD8APwRzAEUEcwBFBHMA" +
  "RQRXAIkE9wC2BLAAcQUOAIIEeQBxBFMAIwTaAHUFYwA6BPEAgwMmAHEE6QCmBNkAiQUIAIMEvwCjBNAAgwR6AGwE5ACDBNAAgwT+" +
  "AHECQQC1AkEAtQQBAFcEAQBrAskA4QLJAG8CyQDsAskAhwNUAJkDVACHB8UAgwLJAOECyQBvAskA7ALJAIcDVACZA1QAhwfFAIMF" +
  "EQAmBa4AcwLJADUCgAEEAfAAuALIADUDnwCZBAAAAAgAAAAEgAEsA58AmQQAAAAIAAAABIABLAHwAKcB8ACnAlUA4QOFAOEDQwCn" +
  "A0MApwMeAIIBywCCAfAAUwJCAI0CQgC1BsYAtQJCALUCQgC1AlcAjQJCALUERwBkBEcAVwU6ALsFOgEABToA/QU6AM8FOgDXBToA" +
  "2QU6ANYFOgCwBToAuwU6AQAFOgD9BToAzwU6ANcFOgDZBToA1gU6ALAFOgDvA5UAAAOVAFcEAQB5BQUAzwVeAGgHUACoA6QAjQNc" +
  "AH0DcQBpBLMAegRdAHICVQBmA4AAfwN2AG8GgwBRBgsAUQaxAGgHfwDcAngArwJ4AKAEtQEsA5cAxQH5AJECQAAAAkAAAAeiAMoK" +
  "ugDKFXQAygq6AMoHogEACroBABV0AQAHogEACroBAAq6AMoOAADKCroAyg4AAMoHogDKCroAyhV0AMoKugDKB6IBAAq6AQAVdAEA" +
  "B6IBAAq6AQAKugDKDgAAygq6AMoOAADKBdMAFgR1AMMAAQAAB8D+EgAAFXT6N/etFKoAAQAAAAAAAAAAAAAAAAAAAQEABAULASwA" +
  "BQAABTMEzQAAAJoFMwTNAAACzQBtAp8AAAIABAMAAAACAASAAAAHAAAAAgAAAAAAAAAAUlNNUwDAACAgrAfA/hIAAAfAAe4AAAAB" +
  "AAAAAAReBdIAAAAgAAgAAAASAN4AAwABBAkAAABQAAAAAwABBAkAAQAWAFAAAwABBAkAAgAOAGYAAwABBAkAAwBIAHQAAwABBAkA" +
  "BAAWAFAAAwABBAkABQA2ALwAAwABBAkABgAWAPIAAwABBAkABwBUAQgAAwABBAkACAAIAVwAAwABBAkACQAgAWQAAwABBAkACwAg" +
  "AYQAAwABBAkADAAgAYQAAwABBAkADQEgAaQAAwABBAkADgA0AsQAAwABBAkAEAAKAvgAAwABBAkAEQAKAwIAAwABBAkAFQAKAvgA" +
  "AwABBAkAFgAKAwIAQwBvAHAAeQByAGkAZwBoAHQAIAAyADAAMQA2ACAAVABoAGUAIABJAG4AdABlAHIAIABQAHIAbwBqAGUAYwB0" +
  "ACAAQQB1AHQAaABvAHIAcwBJAG4AdABlAHIAIABMAGkAZwBoAHQAUgBlAGcAdQBsAGEAcgA0AC4AMAAwADAAOwBnAGkAdAAtAGEA" +
  "NQAyADEAMwAxADUAOQA1ADsAUgBTAE0AUwA7AEkAbgB0AGUAcgAtAEwAaQBnAGgAdABWAGUAcgBzAGkAbwBuACAANAAuADAAMAAw" +
  "ADsAZwBpAHQALQBhADUAMgAxADMAMQA1ADkANQBJAG4AdABlAHIALQBMAGkAZwBoAHQASQBuAHQAZQByACAAVQBJACAAYQBuAGQA" +
  "IABJAG4AdABlAHIAIABpAHMAIABhACAAdAByAGEAZABlAG0AYQByAGsAIABvAGYAIAByAHMAbQBzAC4AcgBzAG0AcwBSAGEAcwBt" +
  "AHUAcwAgAEEAbgBkAGUAcgBzAHMAbwBuAGgAdAB0AHAAcwA6AC8ALwByAHMAbQBzAC4AbQBlAC8AVABoAGkAcwAgAEYAbwBuAHQA" +
  "IABTAG8AZgB0AHcAYQByAGUAIABpAHMAIABsAGkAYwBlAG4AcwBlAGQAIAB1AG4AZABlAHIAIAB0AGgAZQAgAFMASQBMACAATwBw" +
  "AGUAbgAgAEYAbwBuAHQAIABMAGkAYwBlAG4AcwBlACwAIABWAGUAcgBzAGkAbwBuACAAMQAuADEALgAgAFQAaABpAHMAIABsAGkA" +
  "YwBlAG4AcwBlACAAaQBzACAAYQB2AGEAaQBsAGEAYgBsAGUAIAB3AGkAdABoACAAYQAgAEYAQQBRACAAYQB0ADoAIABoAHQAdABw" +
  "ADoALwAvAHMAYwByAGkAcAB0AHMALgBzAGkAbAAuAG8AcgBnAC8ATwBGAEwAaAB0AHQAcAA6AC8ALwBzAGMAcgBpAHAAdABzAC4A" +
  "cwBpAGwALgBvAHIAZwAvAE8ARgBMAEkAbgB0AGUAcgBMAGkAZwBoAHQAAAAAAAIAAAADAAAAFAADAAEAAAAUAAQB8gAAABoAEAAD" +
  "AAoALwA5AH4ArAD/ATEBUyAUIB4gIiAmIKz//wAAACAAMAA6AKAArgExAVIgEyAYICIgJiCs//8AAABOAAAAAAAA/x4AAOCPAADg" +
  "guCO39EAAQAaAAAANgC+ANYAAAF2AAABdgAAAAAAAAAAAOMAiQCsAJsAeQDdAIgAqwCNAI4AzgC+ALIAoQCzAJ0AtQC3ALsAvQC8" +
  "AIsAkwABAAkACgAMAA0AEgATABQAFQAbABwAHQAeAB8AIQApACoAKwAsAC0ALgAzADQANQA2ADgAjwCgAJAAzQDMAN8AOQBBAEMA" +
  "RQBGAEsATABNAE4AVQBWAFcAWQBaAFwAZABlAGYAZwBpAGoAcABxAHIAcwB2AJEAngCSAMIA5ACKAHoAfACcAHsAnwDWAOAA0QDT" +
  "ALkAywDQAOEA0gDBANgA2QDeAGwA1QC4AOIA1wDUALoA2wDaANwAjAAEAAUABgADAAIABwAIAAsADgAPABAAEQAYABkAGgAWAP8A" +
  "IAAlACYAJwAjACIAvwAkAC8AMAAxADIANwB3AGgAPQA6ADsAPwA8AD4AQABEAEgASQBKAEcAUgBTAFQAUAB4AFsAYABhAGIAXgBd" +
  "AMAAXwBtAG4AbwBrAHUAQgB0ACgAYwCpAKoAsACxAK0ArgCvAAAAAwAAAAAAAP6UAG0AAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAA" +
  "DAAAAAAAAAACAA0AAQBBAAEAQwBUAAEAVgBnAAEAaQBrAAEAbQB2AAEAeQB6AAEAfgB+AAEAgACBAAEAjwCQAAEAlgCXAAEA2ADa" +
  "AAEA3ADcAAEA/wEAAAEAAAABAAAACgAkADIAAkRGTFQADmxhdG4ADgAEAAAAAP//AAEAAAABa2VybgAIAAAAAQAAAAEABAAJAAgA" +
  "AgAKABIAAQACAAAAEAABAAIAAAYOAAEAsgAEAAAAVAX2BfYF9gFeAeQBbAF6BfYF9gX2BfYF9gX2BfYBmAX2AaYB5AHkAeQB5AHk" +
  "AeoCCAIWAiQCJAJGAlACVgJgAmYEhgSGBIYCcAJ6AoQCoAKgAooCoAKgAqACrgXOAq4CrgKuArwDDgNuAygDOgNUA24DdAO+BfYD" +
  "3AQKBBAFzgXOBAoEEAQqBCoEKgQ4BFIEgASGBIwF1AXUBc4F9gXUBd4F3gXkBfYF/AABAFQACgALAAwAEgAbABwAHQAhACIAIwAk" +
  "ACUAJgAnACkAKgAtAC4ALwAwADEAMgAzADQANQA2ADcAOABLAFAAVABWAFsAXQBeAGYAaABpAGoAawBsAG0AbgBvAHAAcQBzAHQA" +
  "dQB3AHsAfgCDAIQAhQCHAIgAigCTAKAAqQCqAKsArACtAK4AsgCzALQAuAC8AL8AywDMAM0AzgDQANEA0gDTANQA3QD/AQAAAwCz" +
  "/7sAtP9SAMz/uwADALj/owC7/3UAy/+YAAcAof+YALH/owC4/4AAwv+vAMv+9QDO/68A0v+jAAMAiP+7ALP/uwC0/zsADwA8/68A" +
  "P/+vAEf/mABd/5gAXv+YAGv/mABs/y8AdP+7AIj/uwCd/5gAtP9SALb/rwC4/14Au/9eAMz/jAABAMz/mAAHADz/rwBe/6MAiP+Y" +
  "ALj/rwC7/2kAy/+AAMz/XgADAIj/mAC4/7sAu/9pAAMAuP+jALv/jADL/5gACAA8/48AP/98AIj/gAC0/zsAuP+YALv/LwC//6MA" +
  "y/+YAAIAuP+7ALv/gAABAMz/4wACAFIARQBUAEUAAQBQAEUAAgC7/1IAy/91AAIAu/+vAMv/uwACAKn/dQCt/3UAAQC7/8YABQCp" +
  "/5gArf+YALv/rwDL/7sAzP+7AAMAu/+vAMv/uwDM/7sAAwC0/2kAu/+7AMz/XgAUAAH/rwAC/68AA/+vAAT/rwAF/68ABv+vAAf/" +
  "rwAI/68AG/+vAC3/jAAz/5gAOP+vAKD/mACp/4wArf+MAK//AACw/wAAsv8vALP/LwC0/y8ABgBOAEUATwBFAFEARQBSAEUAUwBF" +
  "AFQARQAEALL/yQCz/8kAtP/JAND/9QAGAK//owCw/6MAsv+7ALP/uwC0/7sAzP+jAAYAg//sAIf/7ACI/6MAm/+MALv/RgDM/rsA" +
  "AQDM/6MAEgAt/4wAM/+AADT/rwA2/2kAN/9pAHD/uwBx/7sAc/+7AHT/uwB1/7sAoP+AAKn/RgCr/7sArP+7AK3/RgDQ/9IA0/+v" +
  "ANT/rwAHAC3/dQAz/7sANv91ADf/dQCg/7sAqf+7AK3/uwALAC3/rwAz/5wAcP+YAHP/mAB0/5gAdf+YAKD/nACp/6kAqv+MAK3/" +
  "qQCu/4wAAQCI/4AABgBs/6MAiP91AJv/AAC7/zsAwv+jAMz/rwADAIP/4wCH//IAsf7pAAYALf9eADP/rwA1/6MANv+YADf/mACg" +
  "/68ACwAt/14AM/9pADT/aQA1/4wANv9GADf/RgA4/4AAhf9pAKD/aQCp/zsArf87AAEALf+MAAEALf+YAFAACQBFAAr/rwAL/68A" +
  "DABFAA0ARQAOAEUADwBFABAARQARAEUAEgBFABP/rwAUAEUAFQBFABgARQAZAEUAHABFAB0ARQAeAEUAHwBFACAARQAh/68AIv+v" +
  "ACP/rwAk/68AJf+vACb/rwAn/68AKP+vACkARQAq/68AKwBFAC3/jAAu/68AL/+vADD/rwAx/68AMv+vADP/XgBBAEUAQgBFAE0A" +
  "RQBOAEUATwBFAFEARQBSAEUAUwBFAFQARQBVAMUAVgBFAFcARQBYAEUAWQBFAFoARQBbAEUAZABFAGYARQBoAEUAcP9eAHP/XgB0" +
  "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" +
  "AAD/af9pAAAAAAAAAAAAAAAAAAAAAP+jAAAAAAAAAAAAAP+7AAAAAAAAAAD/7AAAAAAAAAAA/5gAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAD/7wAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/uwAAAAAAAAAAAAAAAP9p/14AAAAAAAAAAP+6AAAAAAAA/5gAAAAA/9IAAAAA" +
  "/5gAAAAAAAAAAAAA/6MAAAAAAAD/gAAA/+kAAAAAAAAAAAAAAAD/3gAAAAAAAAAA/9IAAAAAAAD/uwAAAAAAAAAAAAAAAP+YAAAA" +
  "AAAAAAD/rwAA/6P/OwAAAAAAAAAA/5gAAAAAAAD/dQAAAAD/uwAAAAD/gAAAAAAAAAAAAAAAAAAAAAAAAP+MAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/jAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAEUAAAAAAAAAAAAAAAAAAAAA/4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/zAAAAAAAAAAAAAAAAAAAAAAAAAAAAXQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/lAAAAAAAAAAD/8wAAAAAAAAAAAAD/zwAAAAAAAAAAAAAAAAAA" +
  "AAD/3gAAAAAAAAAAAAAAAABdAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAA/+IAAAAAAAAAAAAAAAAAAAAAAAD/uwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/rwAA/7sAAAAAAAD/uwAA/68AAAAAAAAAIP8j//P/" +
  "uwAAAAD/uwAAAAAAAAAAAAAAAP+AAAAArgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+YAAAAAAAAAAAAAP/iAAAAAAAA" +
  "AAAAAAAAAAAAAP/SAAAAAAAAAAAAAAAAAAAAAAAA/4wAAAAA/6MAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAP+j/5gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/98AAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAD/9QAAAAAAAAAAAAAAAAAAAAAAAAAAAEUAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGwAA" +
  "AAAAOgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/GAAD/ygAAAAD/jAAAAAAA" +
  "AAAA/68AAAAA/7r/8/+YAAAAAP+jAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/xAAAAAD/3wAAAAAAAP+v/68AAAAA" +
  "AAAAAAAA//IAAAAA/98AAAAAAAAAAAAAAAAAAAAA/9IAAAAAAAAAAAAAAAD/w//SAAAAAAAAAAD/9QAAAAAAAP/SAAAAAAAAAAAA" +
  "AAAAAEUAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/8YAAP/S" +
  "AAAAAAAA/3UAAP87/50AAP9SAAAAAAAAAAD/uwAA/3UAAAAAAAAAAAAAAAAAAAAA/zsAAAAAAAAAAP+cAAD/Uv9GAAD+9QAAAAAA" +
  "AP+AAAD/Rf+jAAAAAP9bAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/5gAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAA/7sAAAAAAAAAAAAAAAD/u/+jAAAAAAAAAAD/owAAAAAAAP+vAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/7sAAAAAAAAAAAAAAAAAAAAAAAAAAP+vAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAArgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+7AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAP/OAAAAAP+7/9H/4AAAAAAAAP/SAAAAFAAA/8YAAAAAAAAAAP/SAAAAAAAAAAAAAAAAACgAAADR/4wAAAAA/0b/gP/EAAAA" +
  "AAAAAAAAAAAAAAAAAP+A/68AAAAAAAAAAAAAAAAAAAAAAAD/xgAAAAAAAAAA/9sAAAAA/3UAAAAAAAAAAAAAAAD/mAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAA/7sAAAAAAAAAAAAAAAD/aQAAAAD/Xv+MAAAAAAAAAAAAAAAAAAAAAAAAAAD/uwAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAD/0gAAAAAAAAAhAAAAAAAAAAAAAP+AAAAAAP/SAAD/uwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAIQAAAAAAAAAAAAAAAAAAAAAAAP+7AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/1AAAAAP9pAAAAAAAAAAAAAAAAAAAA" +
  "AAAA/6MAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/68AAAAA/t7/OwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAA/5j/uwAA/4wAAP+YAAAAAAAA/7sAAAAAAAD/mAAA/4AAAAAAAAAAAAAAAAAAAAAA/5gAAAAyAAD/" +
  "OwAAAAD/I/+AAAAAAAAAAAAAAAAAAAAAAAAA/7v/jAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/mAAA/7v/dAAA/5gAAAAA" +
  "AAD/owAAAAAAAP+YAAD/gAAAAAD/rwAAACEAAAAAAAD/gAAAAAAArv87AAAAAP8Y/zsAAAAA/+kAAAAAAAAAAAAAAAD/u/+MAAAA" +
  "AAAAAAAAAAAAAAAAAAAA/5wAAAAAAAAAUQAAAEUAAAAAAGgAAAAAAAAAAAAAALoAAAC6AAAAAAAAAAAAGwAA/4wArgC6AAAAAAAA" +
  "AAAAAACtAAAAAAAAAAAAAABRAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAF0AAAAAAAAAugAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAD/XgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+7AAAAAAAAAAAAAAAAAAAAAAAA/4AA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/owAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+mAAAAAAAAAAAAAAAAAAD/u/+7AAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/jP/MAAD/WP/JAAAAAP9PAAAAAAAA/5j/TwAAAAAAAP/jAAD/0gAAAAAA" +
  "AAAAAAD/uwAAAAD/aQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/2kAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAA/98AAAAAAAAAAAAAAAAAAAAAAAAAAAAA/9IAAAAA/5gAAAAAAAAAAAAAAAAAAP/sAAAAAAAA/7sAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA6AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/7sAAAAA/5gAAP87" +
  "/yMAAAAAAAAAAAAAAAAAAAAA/0YAAAAAAAAAAAAA/4AAAAAAAAAAAAAAAAAAAP87AAD/AAAAAAAAAAAAAAAAAAAAAAAAAP91AAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAP+v/7oAAP9GAAD/0f+7AAD/uwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/7sAAAAAAAAAAAAA" +
  "/68AAAAA/wz/dQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/8wAAAAAAAAAA/4D/1f+M/usAHf+M/68A" +
  "AAAd/2MAAAAAAAD/gAAA/4wAAAAAAAAAAAAAAAAAAAAA/4wAAAAAAAD/NQAAAAAAAP8AAAAAAP+jAAAAAAAAAAAAAAAA/zv/UgAA" +
  "/+kAAAAA/3UAAP+AAAD/r/7eAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+tAAAAAP87" +
  "AAAAAAAAAAAAAP/OAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/1IAAAAA/4D+0gAAAAAAAAAAAAAAAAAAAAAA" +
  "AP+AAAAAAAAAAAAAAP+AAAAAAAAAAAD/OwAAAAAAAAAA/+wAAAAA/14AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAD/WAAAAAAAAP6vAAAAAAAAAAAAAAAAAAAAAAAA/4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAA/+n/XgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP7pAAAAAAAA/zsAAAAAAAAAAAAA" +
  "AAAAAAAAAAD/owAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/pAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAADoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAA/7sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/gAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAB4AAAAAAAAAAAAAAAD/uwAAAAAAAAAA/8QAAAAAAAD/6QAAAAAAAAAAAAAAAAAA/8wAAAAA" +
  "/5gAAAAAAAAAAP+jAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/2AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/uwAAAAAAAAAAAAAAAAAAAAAAAAAA/84AAAAAAAAAAAAA/8T/3wAA" +
  "AAD/9QAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/uwAAAAAAAAAAAAAAAP+Y/4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+7AAAAAAAA" +
  "AAD/uwAA/vX/RgAAAAAAAAAA/68AAAAAAAD/gP+7AAD/uwAA/7v/jAAAAAAAAAAAAAAAAAAAAAAAAP9SAAD/owAAAAAAAAAAAAAA" +
  "AAAA/68AAAAAAAD/mAAA/7sAAP+YAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/dQAAAAAAAAAAAAAAAAAAAAAAAP9WAAAAAAAA" +
  "AAAAAP97AAAAAAAAAAAAAAAAAAD/uwAA/4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/xgAA//X/" +
  "bwAA/+kAAAAAAAD/6QAA/+8AAAAAAAAAAP/yAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/28AAAAAAAAAAAAAAAAAAAAA" +
  "AAD/mwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP+Y/5gAAP8jAAD/owAAAAAAAP+vAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAP+7AAAAAAC6/wAAAAAA/t7/OwAAAAD/4AAAAAD/3gAAAAAAAP+J/4AAAAAAAAAAAAAAAAAAKAAA/+MAAAAAAAAAAAAA" +
  "AAAAAAAA/9EAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/rwAAAAAAAP+AAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAUAAEAdgAAAHgAegB2AH4AggB5AIUAhwB+AIsA" +
  "lACBAJYAlgCLAJgAmACMAJ0AngCNAKAAoQCPAKQApQCRAKgAsACTALIAtQCcALcAugCgAL0AwgCkAMUAygCqAM0A1QCwANcA2QC5" +
  "AOUA6AC8APIA9QDAAP8A/wDEAAEAAQD/AAUABQAFAAUABQAFAAUABwARABcAFwAEAAcABwAHAAcABwAuABoAAAAAABgAGAAAAAAA" +
  "GAAIABUAGwAAAAAAAAAEAAQABAAEAAQABAAEAAcAIgAEABMAEgANAAgACAAIAAgACAAkACMAGQAMAAwAHgACAAIAAgACAAIAAgAC" +
  "ACYAAQABAAEAAQAAAAEAAQABAAEAAQAfABwAAgAJAAkAJQAJAAkACQAJAAkAFgAAAAAAAgACAAIAAQABAAEAAQABAAEAAQABAAEA" +
  "HAAKAA4AEQAGAAMAAwADAAMAAwADAAsAIAAhAAsACwALABQAAAABABIAAQAAAAAAAAA3AAAAPwArADgAAAAAAD0AKwA3AAAAAAAA" +
  "ADYAOwA0ADUANAA1ADQANQAEACwAAAAsAAAALAAAAAAAAAAAAD4AAAAAAAUADwAAAAAAHQAPAAAAAAAdADEALwAyADIAMQAvAC0A" +
  "LQAAACkAKQApACcAAAAnAA8AOQA6AAAAAAAQAA8AHQAPABAADwAAAAAAEAAPAB0ADwAQAA8AAAAAADMAMwAdADwABAAzACoAKgAA" +
  "AAAAMABAACgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA8ADwAPABAAAAAAAAAAAAAAAAAAAAAAAAAADwAPAA8AEAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAEAAEAAQD/AAUABQAFAAUABQAFAAUABQABAAQABAABAAEAAQABAAEAAQABAAQAAQABABMAEwABAAEAEwAiAAEAAQAB" +
  "AAEAAQAEAAQABAAEAAQABAAEAAQAAQAEAAEAEAAMAAkACQAJAAkACQAWABwAEgANAA0AFwAHAAcABwAHAAcABwAHAAcAAQABAAIA" +
  "AgACAAIAAgACAAIAAgAjAAIAAQAOAA4AHQAOAA4ADgAOABUAAQABAAEAAwADAAMAAgACAAIAAgACAAIAAgACAAMAAgADAAsAAQAG" +
  "AAgACAAIAAgACAAIAAoAGwAZAAoACgAKABgAAQACABAAAgAAAAAAAAAlADAAOAAoACwAAAAlADQANgAAAAAAAAAAACsAMgAAACoA" +
  "AAAqAAAAKgAEAAAAIAAAACAAAAAgAAAAAAAAADcAAQAAABYADwAAAAAAFAAPAAAAAAAUACYAJAAnACcAJgAkACEAIQAAAB4AHgAe" +
  "ABoAGgAaAA8ALQAuAAAAAAARAA8AFAAPABEADwAAAAAAEQAPABQADwARAA8ADwAAACkAKQAUADMABAApAB8AHwAvAAAAMQA5AAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADwAPAA8AEQARAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1" +
  "AAAAAQAAAAoAPABoAAJERkxUAA5sYXRuABIADgAAAAoAAUNBVCAAFAAA//8AAgAAAAEAAP//AAMAAAABAAIAA2NhbHQAFGNjbXAA" +
  "IGxvY2wAJgAAAAQABAAFAAgACQAAAAEAAAAAAAEAAQALABgARgCIAKgAyBIKEmQShBKsFEYbYAAEAAAAAQAIAAEAHgACAAoAFAAB" +
  "AAQAFwACABYAAQAEAFEAAgBQAAEAAgAWAFAABgAAAAEACAABAAoAAgASACYAAQACAB0AVwABAAQAAAACALgAAQAdAAEAAAADAAEA" +
  "BAAAAAIAuAABAFcAAQAAAAIABAAAAAEACAABABIAAQAIAAEABABYAAIAuAABAAEAVwAEAAAAAQAIAAEAEgABAAgAAQAEAQAAAgC4" +
  "AAEAAQAdAAQAAAABAAgAAREmAAgAFgCOAI4BeAHWAdYDzAV8ADgA6gIYAiIA9AIsAjYA/gJAAkoCVAJeAmgCcgJ8AoYBCAKQApoB" +
  "EgKkAq4BHAK4AsICzALWAuAC6gL0Av4BJgMIAxIBMAMcAyYBOgMwAzoDRANOA1gDYgNsA3YBRAOAA4gBTAOQA5gBVAOgA6gAcgG6" +
  "AOkAAgC8ADgAcgGgAaoAfAG0Ab4AhgHIAdIB3AHmAfAB+gIEAg4AkAIYAiIAmgIsAjYApAJAAkoCVAJeAmgCcgJ8AoYArgKQApoA" +
  "uAKkAq4AwgK4AsICzALWAuAC6gL0Av4AzAMIAxAA1AMYAyAA3AMoAzAA5AM4AOsABACjAKMAvADrAAQAowCiALwA6wAEAKMAoQC8" +
  "AOsABACiAKMAvADrAAQAogCiALwA6wAEAKIAoQC8AOsABAChAKMAvADrAAQAoQCiALwA6wAEAKEAoQC8AOoAAwCjALwA6gADAKIA" +
  "vADqAAMAoQC8AOoAAgC8ACsAtgDAAMoA1ADeAOgA8gD8AQYBEAEaASQBLgE4AUIBTAFWAWABagF0AX4BiAGSAZwBpgGwAboBxAHO" +
  "AdgB4gHsAfYCAAIKAhQCHgImAi4CNgI+AkYAWAD2AAIAxAArAFgAYgBsAHYAgACKAJQAngCoALIAvADGANAA2gDkAO4A+AECAQwB" +
  "FgEgASoBNAE+AUgBUgFcAWYBcAF6AYQBjgGYAaIBrAG2AcAByAHQAdgB4AHoAfAA+AAEAKMAowDEAPgABACjAKcAxAD4AAQAowCi" +
  "AMQA+AAEAKMApgDEAPgABACjAKEAxAD4AAQAowClAMQA+AAEAKcAowDEAPgABACnAKcAxAD4AAQApwCiAMQA+AAEAKcApgDEAPgA" +
  "BACnAKEAxAD4AAQApwClAMQA+AAEAKIAowDEAPgABACiAKcAxAD4AAQAogCiAMQA+AAEAKIApgDEAPgABACiAKEAxAD4AAQAogCl" +
  "AMQA+AAEAKYAowDEAPgABACmAKcAxAD4AAQApgCiAMQA+AAEAKYApgDEAPgABACmAKEAxAD4AAQApgClAMQA+AAEAKEAowDEAPgA" +
  "BAChAKcAxAD4AAQAoQCiAMQA+AAEAKEApgDEAPgABAChAKEAxAD4AAQAoQClAMQA+AAEAKUAowDEAPgABAClAKcAxAD4AAQApQCi" +
  "AMQA+AAEAKUApgDEAPgABAClAKEAxAD4AAQApQClAMQA9wADAKMAxAD3AAMApwDEAPcAAwCiAMQA9wADAKYAxAD3AAMAoQDEAPcA" +
  "AwClAMQA9wACAMQAJgBOAFgAYgBsAHYAgACKAJQAngCoALIAvADGANAA2gDkAO4A+AECAQwBFgEgASoBNAE+AUgBUgFcAWQBbAF0" +
  "AXwBhAGMAZQBnAGkAaoA5wAEAKMAowCjAOcABACjAKMAogDnAAQAowCjAKEA5wAEAKMAogCjAOcABACjAKIAogDnAAQAowCiAKEA" +
  "5wAEAKMAoQCjAOcABACjAKEAogDnAAQAowChAKEA5wAEAKIAowCjAOcABACiAKMAogDnAAQAogCjAKEA5wAEAKIAogCjAOcABACi" +
  "AKIAogDnAAQAogCiAKEA5wAEAKIAoQCjAOcABACiAKEAogDnAAQAogChAKEA5wAEAKEAowCjAOcABAChAKMAogDnAAQAoQCjAKEA" +
  "5wAEAKEAogCjAOcABAChAKIAogDnAAQAoQCiAKEA5wAEAKEAoQCjAOcABAChAKEAogDnAAQAoQChAKEA5gADAKMAowDmAAMAowCi" +
  "AOYAAwCjAKEA5gADAKIAowDmAAMAogCiAOYAAwCiAKEA5gADAKEAowDmAAMAoQCiAOYAAwChAKEA5gACAKMA5gACAKIBAAICAgwC" +
  "FgIgAioCNAI+AkgCUgJcAmYCcAJ6AoQCjgKYAqICrAK2AsACygLUAt4C6ALyAvwDBgMQAxoDJAMuAzgDQgNMA1YDYANqA3QDfgOI" +
  "A5IDnAOmA7ADugPEA84D2APiA+wD9gQABAoEFAQeBCgEMgQ8BEYEUARaBGQEbgR4BIIEjASWBKAEqgS0BL4EyATSBNwE5gTwBPoF" +
  "BAUOBRgFIgUsBTYFQAVKBVQFXgVoBXIFfAWGBZAFmgWkBa4FuAXCBcwF1gXgBeoF9AX+BggGEgYcBiYGMAY6BkQGTgZYBmIGbAZ2" +
  "BoAGigaUBp4GqAayBrwGxgbQBtoG5AbuBvgHAgcMBxYHIAcqBzQHPgdIB1IHXAdmB3AHegeEB44HmAeiB6wHtgfAB8oH1AfeB+gH" +
  "8gf8CAYIEAgaCCQILgg4CEIITAhWCGAIagh0CH4IiAiSCJwIpgiwCLoIxAjOCNgI4gjsCPYJAAkKCRQJHgkoCTIJPAlGCVAJWglk" +
  "CW4JeAmCCYwJlgmgCaoJtAm+CcgJ0gncCeYJ8An6CgQKDgoYCiIKLAo2CkAKSgpUCl4KaApyCnoKggqKCpIKmgqiCqoKsgq6CsIK" +
  "ygrSCtoK4grqCvIK+gsCCwoLEgsaCyILKgsyCzoLQgtKC1ILWgtiC2oLcgt6C4ILiguSC5gLngukAPQABACjAKMAowD0AAQAowCj" +
  "AKcA9AAEAKMAowCiAPQABACjAKMApgD0AAQAowCjAKEA9AAEAKMAowClAPQABACjAKcAowD0AAQAowCnAKcA9AAEAKMApwCiAPQA" +
  "BACjAKcApgD0AAQAowCnAKEA9AAEAKMApwClAPQABACjAKIAowD0AAQAowCiAKcA9AAEAKMAogCiAPQABACjAKIApgD0AAQAowCi" +
  "AKEA9AAEAKMAogClAPQABACjAKYAowD0AAQAowCmAKcA9AAEAKMApgCiAPQABACjAKYApgD0AAQAowCmAKEA9AAEAKMApgClAPQA" +
  "BACjAKEAowD0AAQAowChAKcA9AAEAKMAoQCiAPQABACjAKEApgD0AAQAowChAKEA9AAEAKMAoQClAPQABACjAKUAowD0AAQAowCl" +
  "AKcA9AAEAKMApQCiAPQABACjAKUApgD0AAQAowClAKEA9AAEAKMApQClAPQABACnAKMAowD0AAQApwCjAKcA9AAEAKcAowCiAPQA" +
  "BACnAKMApgD0AAQApwCjAKEA9AAEAKcAowClAPQABACnAKcAowD0AAQApwCnAKcA9AAEAKcApwCiAPQABACnAKcApgD0AAQApwCn" +
  "AKEA9AAEAKcApwClAPQABACnAKIAowD0AAQApwCiAKcA9AAEAKcAogCiAPQABACnAKIApgD0AAQApwCiAKEA9AAEAKcAogClAPQA" +
  "BACnAKYAowD0AAQApwCmAKcA9AAEAKcApgCiAPQABACnAKYApgD0AAQApwCmAKEA9AAEAKcApgClAPQABACnAKEAowD0AAQApwCh" +
  "AKcA9AAEAKcAoQCiAPQABACnAKEApgD0AAQApwChAKEA9AAEAKcAoQClAPQABACnAKUAowD0AAQApwClAKcA9AAEAKcApQCiAPQA" +
  "BACnAKUApgD0AAQApwClAKEA9AAEAKcApQClAPQABACiAKMAowD0AAQAogCjAKcA9AAEAKIAowCiAPQABACiAKMApgD0AAQAogCj" +
  "AKEA9AAEAKIAowClAPQABACiAKcAowD0AAQAogCnAKcA9AAEAKIApwCiAPQABACiAKcApgD0AAQAogCnAKEA9AAEAKIApwClAPQA" +
  "BACiAKIAowD0AAQAogCiAKcA9AAEAKIAogCiAPQABACiAKIApgD0AAQAogCiAKEA9AAEAKIAogClAPQABACiAKYAowD0AAQAogCm" +
  "AKcA9AAEAKIApgCiAPQABACiAKYApgD0AAQAogCmAKEA9AAEAKIApgClAPQABACiAKEAowD0AAQAogChAKcA9AAEAKIAoQCiAPQA" +
  "BACiAKEApgD0AAQAogChAKEA9AAEAKIAoQClAPQABACiAKUAowD0AAQAogClAKcA9AAEAKIApQCiAPQABACiAKUApgD0AAQAogCl" +
  "AKEA9AAEAKIApQClAPQABACmAKMAowD0AAQApgCjAKcA9AAEAKYAowCiAPQABACmAKMApgD0AAQApgCjAKEA9AAEAKYAowClAPQA" +
  "BACmAKcAowD0AAQApgCnAKcA9AAEAKYApwCiAPQABACmAKcApgD0AAQApgCnAKEA9AAEAKYApwClAPQABACmAKIAowD0AAQApgCi" +
  "AKcA9AAEAKYAogCiAPQABACmAKIApgD0AAQApgCiAKEA9AAEAKYAogClAPQABACmAKYAowD0AAQApgCmAKcA9AAEAKYApgCiAPQA" +
  "BACmAKYApgD0AAQApgCmAKEA9AAEAKYApgClAPQABACmAKEAowD0AAQApgChAKcA9AAEAKYAoQCiAPQABACmAKEApgD0AAQApgCh" +
  "AKEA9AAEAKYAoQClAPQABACmAKUAowD0AAQApgClAKcA9AAEAKYApQCiAPQABACmAKUApgD0AAQApgClAKEA9AAEAKYApQClAPQA" +
  "BAChAKMAowD0AAQAoQCjAKcA9AAEAKEAowCiAPQABAChAKMApgD0AAQAoQCjAKEA9AAEAKEAowClAPQABAChAKcAowD0AAQAoQCn" +
  "AKcA9AAEAKEApwCiAPQABAChAKcApgD0AAQAoQCnAKEA9AAEAKEApwClAPQABAChAKIAowD0AAQAoQCiAKcA9AAEAKEAogCiAPQA" +
  "BAChAKIApgD0AAQAoQCiAKEA9AAEAKEAogClAPQABAChAKYAowD0AAQAoQCmAKcA9AAEAKEApgCiAPQABAChAKYApgD0AAQAoQCm" +
  "AKEA9AAEAKEApgClAPQABAChAKEAowD0AAQAoQChAKcA9AAEAKEAoQCiAPQABAChAKEApgD0AAQAoQChAKEA9AAEAKEAoQClAPQA" +
  "BAChAKUAowD0AAQAoQClAKcA9AAEAKEApQCiAPQABAChAKUApgD0AAQAoQClAKEA9AAEAKEApQClAPQABAClAKMAowD0AAQApQCj" +
  "AKcA9AAEAKUAowCiAPQABAClAKMApgD0AAQApQCjAKEA9AAEAKUAowClAPQABAClAKcAowD0AAQApQCnAKcA9AAEAKUApwCiAPQA" +
  "BAClAKcApgD0AAQApQCnAKEA9AAEAKUApwClAPQABAClAKIAowD0AAQApQCiAKcA9AAEAKUAogCiAPQABAClAKIApgD0AAQApQCi" +
  "AKEA9AAEAKUAogClAPQABAClAKYAowD0AAQApQCmAKcA9AAEAKUApgCiAPQABAClAKYApgD0AAQApQCmAKEA9AAEAKUApgClAPQA" +
  "BAClAKEAowD0AAQApQChAKcA9AAEAKUAoQCiAPQABAClAKEApgD0AAQApQChAKEA9AAEAKUAoQClAPQABAClAKUAowD0AAQApQCl" +
  "AKcA9AAEAKUApQCiAPQABAClAKUApgD0AAQApQClAKEA9AAEAKUApQClAPMAAwCjAKMA8wADAKMApwDzAAMAowCiAPMAAwCjAKYA" +
  "8wADAKMAoQDzAAMAowClAPMAAwCnAKMA8wADAKcApwDzAAMApwCiAPMAAwCnAKYA8wADAKcAoQDzAAMApwClAPMAAwCiAKMA8wAD" +
  "AKIApwDzAAMAogCiAPMAAwCiAKYA8wADAKIAoQDzAAMAogClAPMAAwCmAKMA8wADAKYApwDzAAMApgCiAPMAAwCmAKYA8wADAKYA" +
  "oQDzAAMApgClAPMAAwChAKMA8wADAKEApwDzAAMAoQCiAPMAAwChAKYA8wADAKEAoQDzAAMAoQClAPMAAwClAKMA8wADAKUApwDz" +
  "AAMApQCiAPMAAwClAKYA8wADAKUAoQDzAAMApQClAPMAAgCjAPMAAgCnAPMAAgCiAPMAAgCmAAEACAChAKIAowClAKYApwC7AMMA" +
  "BgAAAAQADgAeAC4AQAADAAAAAgBcAt4AAQk+AAAAAwAAAAIAbAA0AAEJLgAAAAMAAAACADwCvgAAAAEAAAAGAAMAAAACAEoAEgAA" +
  "AAEAAAAHAAEAAgChAKUABAAAAAEACAABAAgAAQAOAAEAAQC7AAEABADlAAIAoQAEAAAAAQAIAAEACAABAA4AAQABAMMAAgAGAAwA" +
  "8gACAKEA8gACAKUABAAAAAEACAABAX4ACAAWAEwAZgEoAUYBUAFaAWwABwAQABoAIgAqAQYAMAEMAPEABAC9AL0AvADoAAMAvQC9" +
  "APAAAwC9ALwA7gACAOkA7wACAOoABQAMAOQA7AAUAPQA7QADAL0AvADsAAIAvAASACYAMAA6AEQATgBYAGIAbAB2AH4AhgCOAJYA" +
  "ngCmAK4AtgC8AP4ABAC9AL0AvAD+AAQAvQC9AMQA/gAEAL0AxQC8AP4ABAC9AMUAxAD+AAQAxQC9ALwA/gAEAMUAvQDEAP4ABADF" +
  "AMUAvAD+AAQAxQDFAMQA9QADAL0AvQD1AAMAvQDFAP0AAwC9ALwA/QADAL0AxAD1AAMAxQC9APUAAwDFAMUA/QADAMUAvAD9AAMA" +
  "xQDEAPsAAgD2APwAAgD3AAMACAAQABgA+gADAL0AxAD6AAMAxQDEAPkAAgDEAAEABADuAAIAvAABAAQA7wACALwAAgAGAAwA+wAC" +
  "ALwA+wACAMQAAgAGAAwA/AACALwA/AACAMQAAQAIALsAvQDDAMUA5QDmAPIA8wAGAAAAPgCCAJwAtgDQAPIBJAE2AUoBYAF4AYoB" +
  "nAGwAcQB2gHqAfwCEAIiAnQCggKSAqQCsgLCAvADBAMWAyoDQANSA2YDfAOUA64DwgPYA/AECgQmBDwEVARuBIoFFgVgBXQFigWi" +
  "BbgF0AXqBgIGHAZABlQGagaABpgGuAbQBuoAAwAAAAEAFAACAIQAaAABAAAACgABAAEAtQADAAEAegABABQAAQBOAAEAAAAKAAEA" +
  "AQChAAMAAQBgAAEAFAABADQAAQAAAAoAAQABAKIAAwABAEYAAQAUAAEAGgABAAAACgABAAEAowABAAIAjgCVAAMAAgAUACQAAQAs" +
  "AAAAAQAAAAoAAQAGAKEAogCjAKUApgCnAAEAAgC1ALYAAQABAI4AAwADAUYEMgGwAAEEMgAAAAAAAwAEATQBNAQgAZ4AAQQgAAAA" +
  "AAADAAUBIAEgASAEDAGKAAEEDAAAAAAAAwAGAQoBCgEKAQoD9gF0AAED9gAAAAAAAwACA94BXAABA94AAQC+AAAAAwABAUoAAQPM" +
  "AAIFfgCsAAAAAwABATgAAQO6AAMFbAVsAJoAAAADAAIDpgEkAAEDpgACBVgAhgAAAAMAAgOSARAAAQOSAAMFRAVEAHIAAAADAAEA" +
  "+gABA3wAAQBcAAAAAwAAAAEDbAADAEwA6gNsAAAAAwAAAAEDWgAEADoAbgDYA1oAAAADAAMAJgDEA0YAAQNGAAAAAAADAAQAFABI" +
  "ALIDNAABAzQAAAAAAAIACAABABYAAAAYADgAFgB3AHcANwB5AIwAOACeAJ4ATADVANUATQDaAN0ATgD/AQAAUgACAAEAAQEAAAAA" +
  "AwABAGAAAQI0AAAAAAADAAICJgBSAAECJgAAAAAAAwADAhYCFgBCAAECFgAAAAAAAwAAAAECBAABADAAAAADAAAAAQH2AAIB9gAi" +
  "AAAAAwAAAAEB5gADAeYB5gASAAAAAgAEADkAUAAAAFIAawAYAG0AdgAyAHgAeAA8AAMAAgQYAmYAAQJmAAIEGAHaAAAAAwABAcYA" +
  "AQGkAAAAAQAAAAoAAwACA/IBtAABAZIAAAABAAAACgADAAMD3gPeAaAAAQF+AAAAAQAAAAoAAwAAAAEBaAABAYoAAQAAAAoAAwAA" +
  "AAEBVgACAVYBeAABAAAACgADAAAAAQFCAAMBQgFCAWQAAQAAAAoAAwAAAAEBLAAEASwBLAEsAU4AAQAAAAoAAwAAAAEBFAAFARQB" +
  "FAEUARQBNgABAAAACgADAAAAAQD6AAIDWgEcAAEAAAAKAAMAAAABAOYAAwDmA0YBCAABAAAACgADAAAAAQDQAAQA0ADQAzAA8gAB" +
  "AAAACgADAAAAAQC4AAUAuAC4ALgDGADaAAEAAAAKAAMAAAABAJ4ABgCeAJ4AngCeAv4AwAABAAAACgADAAAAAQCCAAMC4gLiAKQA" +
  "AQAAAAoAAwAAAAEAbAAEAGwCzALMAI4AAQAAAAoAAwAAAAEAVAAFAFQAVAK0ArQAdgABAAAACgADAAAAAQA6AAYAOgA6ADoCmgKa" +
  "AFwAAQAAAAoAAwAAAAEAHgAHAB4AHgAeAB4CfgJ+AEAAAQAAAAoAAgAFAI0AkwAAAKEApAAHALUAtQALALsAwgAMAOUA8QAUAAIA" +
  "DAABABYAAAAYADgAFgB3AHcANwB5AIwAOACUAJoATACeAJ4AUwClAKgAVAC2ALYAWADDAMoAWQDVANUAYQDaAN0AYgDyAQAAZgAD" +
  "AAIAFAA2AAEAQAAAAAEAAAAKAAIABQCdAJ4AAACpALAAAgCyALQACgC3ALcADQDMAM4ADgACAAEAlACZAAAAAgABAI0AkgAAAAMA" +
  "AQGwAAEA2AABAbAAAQAAAAoAAwACAZQBnAABAMQAAQGcAAEAAAAKAAMAAwF+AX4BhgABAK4AAQGGAAEAAAAKAAMAAQFuAAEAlgAC" +
  "AWYBbgABAAAACgADAAIBUAFYAAEAgAACAVABWAABAAAACgADAAMBOAE4AUAAAQBoAAIBOAFAAAEAAAAKAAMAAQEmAAEATgADAR4B" +
  "HgEmAAEAAAAKAAMAAgEGAQ4AAQA2AAMBBgEGAQ4AAQAAAAoAAwADAOwA7AD0AAEAHAADAOwA7AD0AAEAAAAKAAEAAgC/AM4AAwAB" +
  "AG4AAQDCAAEA0AABAAAACgADAAIAvAC8AAEArgABALwAAQAAAAoAAwACAJ4ARAABAJgAAQCmAAEAAAAKAAMAAgCIAC4AAQCCAAIA" +
  "iACQAAEAAAAKAAMAAQAWAAEAagACAHAAeAABAAAACgACAAEAfwCHAAAAAwADAFAAWABYAAEASgABAFgAAQAAAAoAAwADADgAQABA" +
  "AAEAMgACADgAQAABAAAACgADAAIAJgAmAAEAGAACAB4AJgABAAAACgABAAEAcgABAAIA4wDkAAIAAQB+AIcAAAABAAAAAQAIAAIA" +
  "TAAjAMcAlACVAJYAlwCYAJkAmgClAKYApwCoALYAwwDEAMUAxgDHAMgAyQDKAM8A8gDzAPQA9QD2APcA+AD5APoA+wD8AP0A/gAC" +
  "AAcAcgByAAAAjQCTAAEAoQCkAAgAtQC1AAwAuwDCAA0AzgDOABUA5QDxABYAAA==";
