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
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion
} = baileys;

if (typeof makeWASocket !== "function") {
  throw new Error("Impossibile trovare makeWASocket.");
}

const DATA_DIR = config.dataDir || "./data";
const PREFIX = config.prefix || ".";
const BOT_NAME = config.botName || "DRAIN BOT";
const WARN_LIMIT = Number(config.warnLimit) || 3;
const OWNER_NUMBER = String(
  process.env.OWNER_NUMBER || config.ownerNumber || ""
).replace(/\D/g, "");

fs.mkdirSync(DATA_DIR, { recursive: true });

const AUTH_DIR = path.join(DATA_DIR, "session");
const DB_FILE = path.join(DATA_DIR, "database.json");

/* ---------------------------- DATABASE ---------------------------- */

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

function saveDB() {
  const tmp = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, DB_FILE);
}

function groupSettings(jid) {
  db.groups[jid] ??= {};
  const s = db.groups[jid];

  s.antilink ??= false;
  s.welcome ??= false;
  s.welcomeText ??= "Benvenuto/a @user nel gruppo!";
  s.warns ??= {};
  s.rules ??= "Regole non ancora impostate.";
  s.night ??= false;
  s.filters ??= [];

  return s;
}

/* ----------------------------- HELPERS ---------------------------- */

function jidNumber(jid = "") {
  return String(jid).split("@")[0].split(":")[0];
}

function sameJid(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;

  try {
    if (
      typeof baileys.areJidsSameUser === "function" &&
      baileys.areJidsSameUser(a, b)
    ) {
      return true;
    }
  } catch {}

  const [userA, serverA] = String(a).split("@");
  const [userB, serverB] = String(b).split("@");

  return Boolean(
    userA &&
    userB &&
    serverA === serverB &&
    userA.split(":")[0] === userB.split(":")[0]
  );
}

function isOwner(jid) {
  return Boolean(OWNER_NUMBER) && jidNumber(jid) === OWNER_NUMBER;
}

function getContent(msg) {
  return (
    baileys.normalizeMessageContent?.(msg.message) ??
    msg.message ??
    {}
  );
}

function getText(msg) {
  const c = getContent(msg);

  return (
    c.conversation ??
    c.extendedTextMessage?.text ??
    c.imageMessage?.caption ??
    c.videoMessage?.caption ??
    c.documentMessage?.caption ??
    ""
  );
}

function getContextInfo(msg) {
  const c = getContent(msg);
  return (
    c.extendedTextMessage?.contextInfo ??
    c.imageMessage?.contextInfo ??
    c.videoMessage?.contextInfo ??
    {}
  );
}

function mentioned(msg) {
  return getContextInfo(msg).mentionedJid ?? [];
}

function containsLink(value = "") {
  const text = String(value)
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "");

  const expanded = text
    .replace(/\[\s*dot\s*\]|\(\s*dot\s*\)|\[\s*\.\s*\]|\(\s*\.\s*\)/gi, ".")
    .replace(/\s*\.\s*/g, ".");

  const compact = text.replace(/\s+/g, "");

  return (
    /https?:\/\//i.test(compact) ||
    /www\./i.test(expanded) ||
    /chat\.whatsapp\.com/i.test(expanded) ||
    /(?:^|[\s([{])(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s]*)?/i.test(expanded)
  );
}

function isGroup(jid) {
  return Boolean(jid?.endsWith("@g.us"));
}

function isAdminParticipant(p) {
  return Boolean(
    p?.admin === "admin" ||
    p?.admin === "superadmin" ||
    p?.admin === true ||
    p?.superadmin ||
    p?.isAdmin ||
    p?.isSuperAdmin
  );
}

function findParticipant(metadata, ...jids) {
  if (!metadata?.participants) return undefined;

  const wanted = jids.filter(Boolean);

  return metadata.participants.find(p => {
    const ids = [p.id, p.jid, p.lid, p.phoneNumber].filter(Boolean);
    return wanted.some(j => ids.some(i => sameJid(i, j)));
  });
}

function findBotParticipant(metadata, socket) {
  return findParticipant(
    metadata,
    socket?.user?.id,
    socket?.user?.lid,
    socket?.user?.phoneNumber,
    socket?.user?.jid
  );
}

/* ------------------------ CONNESSIONE WHATSAPP -------------------- */

let sock;
let startPromise = null;
let pendingStart = false;
let reconnectTimer;
let reconnectAttempts = 0;
let loggedOut = false;

function scheduleReconnect(minDelay = 0) {
  if (reconnectTimer || loggedOut) return;

  const delay = Math.max(
    minDelay,
    Math.min(1000 * 2 ** reconnectAttempts, 60000)
  );
  reconnectAttempts++;

  console.log(`Riconnessione WhatsApp tra ${Math.round(delay / 1000)} secondi.`);

  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    start().catch(error => {
      console.error("Riconnessione fallita:", error.message);
      scheduleReconnect();
    });
  }, delay);
}

async function getVersion() {
  for (const fn of [fetchLatestBaileysVersion, fetchLatestWaWebVersion]) {
    if (typeof fn !== "function") continue;
    try {
      const { version } = await fn();
      if (Array.isArray(version)) {
        console.log("Versione WhatsApp Web:", version.join("."));
        return version;
      }
    } catch (error) {
      console.error("Versione non recuperata:", error.message);
    }
  }
  console.log("Uso la versione predefinita di Baileys.");
  return undefined;
}

function closeSocket(s) {
  if (!s) return;
  try {
    s.end?.(new Error("Chiusura socket"));
  } catch {}
}

async function connect() {
  fs.mkdirSync(AUTH_DIR, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const version = await getVersion();

  // chiude un eventuale socket precedente
  const old = sock;
  sock = undefined;
  closeSocket(old);

  const socketConfig = {
    auth: state,
    logger: pino({ level: process.env.LOG_LEVEL || "silent" }),
    printQRInTerminal: false,
    generateHighQualityLinkPreview: false,
    markOnlineOnConnect: false,
    syncFullHistory: false
  };

  // se version è undefined NON va passata (sovrascriverebbe il default)
  if (version) socketConfig.version = version;

  const currentSock = makeWASocket(socketConfig);
  sock = currentSock;

  let pairingStarted = false;

  let saveCredsQueue = Promise.resolve();
  currentSock.ev.on("creds.update", () => {
    saveCredsQueue = saveCredsQueue
      .then(() => saveCreds())
      .catch(error => {
        console.error(
          "Errore salvataggio credenziali:",
          error.message
        );
      });
  });

  currentSock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (sock !== currentSock || type !== "notify") return;

    for (const msg of messages) {
      try {
        await handleMessage(msg);
      } catch (error) {
        console.error("Errore gestione messaggio:", error);
      }
    }
  });

  currentSock.ev.on("group-participants.update", async update => {
    if (sock !== currentSock) return;
    try {
      await handleParticipantsUpdate(update);
    } catch (error) {
      console.error("Errore aggiornamento gruppo:", error);
    }
  });

  currentSock.ev.on("connection.update", async update => {
    if (sock !== currentSock) return; // ignora eventi di socket vecchi

    const { connection, lastDisconnect, qr } = update;

    // Il socket è pronto per il pairing quando WhatsApp manda il "qr".
    // Richiediamo il codice UNA SOLA volta per socket.
    if (
      qr &&
      !state.creds.registered &&
      !pairingStarted &&
      OWNER_NUMBER
    ) {
      pairingStarted = true;

      try {
        const code = await currentSock.requestPairingCode(OWNER_NUMBER);

        console.log("====================================================");
        console.log("👉 CODICE DI COLLEGAMENTO WHATSAPP:", code);
        console.log("👉 Numero:", OWNER_NUMBER);
        console.log("👉 WhatsApp > Dispositivi collegati > Collega con numero di telefono");
        console.log("👉 Inseriscilo SUBITO, scade in circa un minuto.");
        console.log("====================================================");
      } catch (error) {
        console.error("Richiesta codice fallita:", error.message);
        pairingStarted = false;
      }
    }

    if (connection === "connecting") {
      console.log("Connessione a WhatsApp in corso...");
    }

    if (connection === "open") {
      reconnectAttempts = 0;
      console.log(`${BOT_NAME} connesso a WhatsApp.`);
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const errorMessage =
        lastDisconnect?.error?.message || "Nessun dettaglio disponibile";

      console.log("Connessione chiusa:", statusCode, "-", errorMessage);

      const isRegistered = Boolean(state.creds?.registered);

      // 515: normale subito dopo il pairing, riavvio immediato
      if (statusCode === DisconnectReason.restartRequired) {
        console.log("Restart required (515): riconnessione immediata...");
        reconnectAttempts = 0;
        start().catch(error => {
          console.error("Riavvio 515 fallito:", error.message);
          scheduleReconnect();
        });
        return;
      }

      // Non ancora registrato: pairing fallito/scaduto.
      // Si riparte con un NUOVO socket e un nuovo codice (con un po' di pausa).
      if (!isRegistered) {
        console.log("Pairing non completato. Nuovo tentativo con nuovo codice...");
        scheduleReconnect(5000);
        return;
      }

      // Sessione registrata ma disconnessa dall'utente
      if (statusCode === DisconnectReason.loggedOut) {
        loggedOut = true;
        console.error("Sessione non più valida: la cancello e riavvio.");
        try {
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        } catch {}
        // Il processo esce: Render/PM2 lo riavvia con sessione pulita
        process.exit(1);
      }

      if (statusCode === DisconnectReason.connectionReplaced) {
        console.error(
          "Sessione sostituita da un altro dispositivo/istanza. Non riconnetto."
        );
        return;
      }

      scheduleReconnect();
    }
  });
}

async function start() {
  if (loggedOut) return;

  if (startPromise) {
    pendingStart = true;
    return startPromise;
  }

  startPromise = (async () => {
    try {
      await connect();
    } catch (error) {
      console.error("Errore avvio bot:", error);
      scheduleReconnect();
    } finally {
      startPromise = null;

      if (pendingStart) {
        pendingStart = false;
        start().catch(error => {
          console.error("Errore riconnessione in coda:", error.message);
          scheduleReconnect();
        });
      }
    }
  })();

  return startPromise;
}

/* ------------------------------ INVIO ----------------------------- */

async function getGroupMetadata(jid) {
  try {
    return await sock.groupMetadata(jid);
  } catch (error) {
    console.error("Errore recupero informazioni gruppo:", error.message);
    return null;
  }
}

async function sendText(jid, text, options = {}) {
  return sock.sendMessage(jid, { text, ...options });
}

async function handleParticipantsUpdate(update) {
  const { id, participants, action } = update;
  if (action !== "add") return;

  const settings = groupSettings(id);
  if (!settings.welcome) return;

  for (const participant of participants) {
    const jid = typeof participant === "string" ? participant : participant.id;

    const welcomeText = settings.welcomeText.replace(
      /@user/g,
      `@${jidNumber(jid)}`
    );

    await sendText(id, welcomeText, { mentions: [jid] });
  }
}

/* ----------------------------- MESSAGGI --------------------------- */

async function handleMessage(msg) {
  if (!msg.message || msg.key.fromMe) return;

  const receivedAt = performance.now();

  const jid = msg.key.remoteJid;
  if (!jid || jid === "status@broadcast") return;

  const group = isGroup(jid);
  const sender = msg.key.participant ?? msg.key.participantAlt ?? jid;
  const text = getText(msg).trim();

  if (!text) return;

  let metadata = null;
  let senderParticipant = null;
  let botParticipant = null;

  if (group) {
    metadata = await getGroupMetadata(jid);
    if (!metadata) return;

    senderParticipant = findParticipant(
      metadata,
      sender,
      msg.key.participant,
      msg.key.participantAlt
    );
    botParticipant = findBotParticipant(metadata, sock);
  }

  const senderIsAdmin = group && isAdminParticipant(senderParticipant);
  const botIsAdmin = group && isAdminParticipant(botParticipant);
  const settings = group ? groupSettings(jid) : null;
  const privileged = senderIsAdmin || isOwner(sender);

  // NIGHT MODE
  if (group && settings.night && !privileged) {
    if (botIsAdmin) {
      try {
        await sock.sendMessage(jid, { delete: msg.key });
      } catch (error) {
        console.error("Errore night mode:", error.message);
      }
    }
    return;
  }

  // ANTILINK
  if (group && settings.antilink && containsLink(text) && !privileged) {
    if (botIsAdmin) {
      try {
        await sock.sendMessage(jid, { delete: msg.key });
        await sendText(
          jid,
          `⚠️ @${jidNumber(sender)}, i link non sono consentiti!`,
          { mentions: [sender] }
        );
      } catch (error) {
        console.error("Errore anti-link:", error.message);
      }
    } else {
      console.log("Anti-link: il bot non è amministratore.");
    }
    return;
  }

  // FILTRO PAROLE
  if (group && settings.filters.length && !privileged) {
    const lower = text.toLowerCase();

    if (settings.filters.some(word => lower.includes(word))) {
      if (botIsAdmin) {
        try {
          await sock.sendMessage(jid, { delete: msg.key });
          await sendText(
            jid,
            `⚠️ @${jidNumber(sender)}, hai usato una parola non consentita.`,
            { mentions: [sender] }
          );
        } catch (error) {
          console.error("Errore filtro parole:", error.message);
        }
      }
      return;
    }
  }

  if (!text.startsWith(PREFIX)) return;

  const args = text.slice(PREFIX.length).trim().split(/\s+/);
  const command = (args.shift() || "").toLowerCase();

  if (!command) return;

  const reply = message => sendText(jid, message, { quoted: msg });

  const requireGroup = async () => {
    if (!group) {
      await reply("❌ Questo comando funziona solo nei gruppi.");
      return false;
    }
    return true;
  };

  const requireAdmin = async () => {
    if (!(await requireGroup())) return false;

    if (!privileged) {
      await reply("❌ Devi essere amministratore del gruppo.");
      return false;
    }
    return true;
  };

  const requireBotAdmin = async () => {
    console.log("BOT ADMIN CHECK:", {
      found: Boolean(botParticipant),
      admin: botParticipant?.admin ?? false,
      superadmin: botParticipant?.superadmin ?? false
    });

    if (!botIsAdmin) {
      await reply("❌ Devo essere amministratore del gruppo.");
      return false;
    }
    return true;
  };

  switch (command) {
    case "menu":
    case "help":
    case "start": {
      await reply(
`${BOT_NAME} — BOT WHATSAPP

╭━━━〔 GENERAL 〕
┃ .start
┃ .menu
┃ .ping
┃ .alive
┃ .info
┃ .id
┃ .groupinfo
┃ .rules
┃ .link
╰━━━━━━━━━━━━

╭━━━〔 MODERAZIONE 〕
┃ .warn @utente
┃ .kick @utente
┃ .ban @utente
┃ .del (rispondendo a un messaggio)
┃ .tagall
┃ .hidetag
┃ .report
╰━━━━━━━━━━━━

╭━━━〔 GRUPPO 〕
┃ .mute
┃ .unmute
┃ .night on/off
┃ .antilink on/off
┃ .welcome on/off
╰━━━━━━━━━━━━

╭━━━〔 CONFIGURAZIONE 〕
┃ .settings
┃ .setwelcome testo
┃ .setrules testo
┃ .filter add parola
┃ .filter rm parola
┃ .filter list
╰━━━━━━━━━━━━

DRAIN BOT — Powered by drainn`
      );
      break;
    }

    case "ping": {
      const elapsed = (performance.now() - receivedAt).toFixed(3);
      await reply(`.PONG ${elapsed}ms ⚡️`);
      break;
    }

    case "alive": {
      await reply(`${BOT_NAME} è online!\nVersione: V.01 Beta`);
      break;
    }

    case "settings":
    case "config": {
      if (!(await requireGroup())) break;

      await reply(
`⚙️ IMPOSTAZIONI GRUPPO

Antilink: ${settings.antilink ? "ON" : "OFF"}
Welcome: ${settings.welcome ? "ON" : "OFF"}
Night mode: ${settings.night ? "ON" : "OFF"}
Warn: ${WARN_LIMIT}
Regole: ${settings.rules}`
      );
      break;
    }

    case "info":
    case "id":
    case "groupinfo": {
      if (!(await requireGroup())) break;

      const fresh = await getGroupMetadata(jid);

      if (!fresh) {
        await reply("❌ Non riesco a recuperare le informazioni del gruppo.");
        break;
      }

      await reply(
`ℹ️ INFO GRUPPO

Nome: ${fresh.subject}
ID: ${fresh.id}
Membri: ${fresh.participants.length}`
      );
      break;
    }

    case "report": {
      if (!(await requireGroup())) break;

      const reportText = args.join(" ").trim();

      if (!reportText) {
        await reply("Uso: .report descrizione del problema");
        break;
      }

      await sendText(
        jid,
        `🚨 SEGNALAZIONE\nDa: @${jidNumber(sender)}\n\n${reportText}`,
        { mentions: [sender] }
      );
      await reply("✅ Segnalazione pubblicata nel gruppo.");
      break;
    }

    case "mute":
    case "unmute": {
      if (!(await requireAdmin())) break;
      if (!(await requireBotAdmin())) break;

      const announcement = command === "mute";

      try {
        await sock.groupSettingUpdate(
          jid,
          announcement ? "announcement" : "not_announcement"
        );

        await reply(
          announcement
            ? "🔒 Gruppo chiuso: solo gli amministratori possono scrivere."
            : "🔓 Gruppo riaperto: tutti possono scrivere."
        );
      } catch (error) {
        console.error("Errore mute/unmute:", error.message);
        await reply("❌ Non sono riuscito a modificare le impostazioni del gruppo.");
      }
      break;
    }

    case "night": {
      if (!(await requireAdmin())) break;

      const option = args[0]?.toLowerCase();

      if (option !== "on" && option !== "off") {
        await reply("Uso: .night on oppure .night off");
        break;
      }

      settings.night = option === "on";
      saveDB();

      await reply(
        settings.night
          ? "🌙 Modalità notturna attivata."
          : "☀️ Modalità notturna disattivata."
      );
      break;
    }

    case "filter": {
      if (!(await requireAdmin())) break;

      const action = args[0]?.toLowerCase();
      const word = args.slice(1).join(" ").trim();

      if (action === "list") {
        await reply(
          settings.filters.length
            ? `🚫 PAROLE FILTRATE\n\n${settings.filters.join("\n")}`
            : "Nessuna parola filtrata."
        );
        break;
      }

      if (!["add", "rm"].includes(action) || !word) {
        await reply("Uso: .filter add parola | .filter rm parola | .filter list");
        break;
      }

      const normalized = word.toLowerCase();

      if (action === "add") {
        if (!settings.filters.includes(normalized)) {
          settings.filters.push(normalized);
        }
        saveDB();
        await reply("✅ Parola filtrata aggiunta.");
      } else {
        settings.filters = settings.filters.filter(i => i !== normalized);
        saveDB();
        await reply("✅ Parola filtrata rimossa.");
      }
      break;
    }

    case "rules": {
      if (!(await requireGroup())) break;
      await reply(`📜 REGOLE DEL GRUPPO\n\n${settings.rules}`);
      break;
    }

    case "link": {
      if (!(await requireAdmin())) break;

      try {
        const code = await sock.groupInviteCode(jid);
        await reply(`🔗 Link del gruppo:\nhttps://chat.whatsapp.com/${code}`);
      } catch (error) {
        console.error("Errore link:", error.message);
        await reply("❌ Non riesco a recuperare il link. Controlla che il bot sia amministratore.");
      }
      break;
    }

    case "setrules": {
      if (!(await requireAdmin())) break;

      const rules = args.join(" ").trim();

      if (!rules) {
        await reply("Uso: .setrules testo delle regole");
        break;
      }

      settings.rules = rules;
      saveDB();
      await reply("✅ Regole del gruppo aggiornate.");
      break;
    }

    case "tagall":
    case "hidetag": {
      if (!(await requireAdmin())) break;

      const fresh = await getGroupMetadata(jid);
      if (!fresh) break;

      const mentions = fresh.participants.map(p => p.id).filter(Boolean);
      const message = args.join(" ") || "Attenzione a tutti!";

      await sendText(jid, message, { mentions });
      break;
    }

    case "antilink": {
      if (!(await requireAdmin())) break;

      const value = args[0]?.toLowerCase();

      if (!["on", "off"].includes(value)) {
        await reply("Utilizzo: .antilink on oppure .antilink off");
        break;
      }

      settings.antilink = value === "on";
      saveDB();
      await reply(`✅ Anti-link ${value.toUpperCase()}.`);
      break;
    }

    case "welcome": {
      if (!(await requireAdmin())) break;

      const value = args[0]?.toLowerCase();

      if (!["on", "off"].includes(value)) {
        await reply("Utilizzo: .welcome on oppure .welcome off");
        break;
      }

      settings.welcome = value === "on";
      saveDB();
      await reply(`✅ Welcome ${value.toUpperCase()}.`);
      break;
    }

    case "setwelcome": {
      if (!(await requireAdmin())) break;

      const welcomeText = args.join(" ").trim();

      if (!welcomeText) {
        await reply("Uso: .setwelcome Benvenuto/a @user!");
        break;
      }

      settings.welcomeText = welcomeText;
      settings.welcome = true;
      saveDB();
      await reply("✅ Messaggio di benvenuto aggiornato e attivato.");
      break;
    }

    case "del": {
      if (!(await requireAdmin())) break;
      if (!(await requireBotAdmin())) break;

      const ctx = getContextInfo(msg);

      if (!ctx.stanzaId) {
        await reply("Rispondi al messaggio da eliminare con .del");
        break;
      }

      try {
        await sock.sendMessage(jid, {
          delete: {
            remoteJid: jid,
            fromMe: false,
            id: ctx.stanzaId,
            participant: ctx.participant
          }
        });
      } catch (error) {
        console.error("Errore del:", error.message);
        await reply("❌ Non sono riuscito a eliminare il messaggio.");
      }
      break;
    }

    case "warn": {
      if (!(await requireAdmin())) break;

      const targetMention = mentioned(msg)[0];

      if (!targetMention) {
        await reply("Menziona un utente: .warn @utente");
        break;
      }

      const fresh = await getGroupMetadata(jid);
      const targetP = fresh && findParticipant(fresh, targetMention);

      if (targetP && isAdminParticipant(targetP)) {
        await reply("❌ Non puoi avvertire un amministratore.");
        break;
      }

      const key = targetMention;
      settings.warns[key] = (settings.warns[key] || 0) + 1;
      const count = settings.warns[key];
      saveDB();

      await sendText(
        jid,
        `⚠️ @${jidNumber(targetMention)} ha ricevuto un avvertimento (${count}/${WARN_LIMIT}).`,
        { mentions: [targetMention] }
      );

      if (count >= WARN_LIMIT) {
        if (botIsAdmin && targetP) {
          try {
            await sock.groupParticipantsUpdate(
              jid,
              [targetP.id || targetP.jid || targetMention],
              "remove"
            );
            delete settings.warns[key];
            saveDB();
            await reply("🚫 Limite di avvertimenti raggiunto: utente espulso.");
          } catch (error) {
            console.error("Errore espulsione warn:", error.message);
          }
        } else {
          await reply("⚠️ Limite raggiunto, ma non posso espellere (il bot non è admin).");
        }
      }
      break;
    }

    case "kick":
    case "ban": {
      if (!(await requireAdmin())) break;
      if (!(await requireBotAdmin())) break;

      const targetMention = mentioned(msg)[0];

      if (!targetMention) {
        await reply(`Menziona chi vuoi espellere: .${command} @utente`);
        break;
      }

      const fresh = await getGroupMetadata(jid);
      if (!fresh) break;

      const target = findParticipant(fresh, targetMention);

      if (!target) {
        await reply("❌ Non trovo questo membro nel gruppo.");
        break;
      }

      if (isAdminParticipant(target)) {
        await reply("❌ Non posso espellere un amministratore.");
        break;
      }

      const targetJid = target.id || target.jid || target.lid;

      if (!targetJid) {
        await reply("❌ Non riesco a identificare questo membro.");
        break;
      }

      pendingKick.set(jid, {
        target: targetJid,
        requester: sender,
        expires: Date.now() + 30000
      });

      await reply("Confermi l'espulsione? Scrivi .confermakick entro 30 secondi.");
      break;
    }

    case "confermakick": {
      if (!(await requireAdmin())) break;
      if (!(await requireBotAdmin())) break;

      const pending = pendingKick.get(jid);

      if (!pending) {
        await reply("Non c'è nessuna espulsione da confermare.");
        break;
      }

      if (Date.now() > pending.expires) {
        pendingKick.delete(jid);
        await reply("Richiesta scaduta. Usa nuovamente .kick.");
        break;
      }

      if (!sameJid(sender, pending.requester)) {
        await reply("Solo chi ha richiesto il kick può confermarlo.");
        break;
      }

      const fresh = await getGroupMetadata(jid);
      if (!fresh) break;

      const target = findParticipant(fresh, pending.target);

      if (!target) {
        pendingKick.delete(jid);
        await reply("Il membro non è più nel gruppo.");
        break;
      }

      if (isAdminParticipant(target)) {
        pendingKick.delete(jid);
        await reply("Non posso espellere un amministratore.");
        break;
      }

      const targetJid = target.id || target.jid || target.lid;

      if (!targetJid) {
        pendingKick.delete(jid);
        await reply("Non riesco a identificare questo membro.");
        break;
      }

      try {
        await sock.groupParticipantsUpdate(jid, [targetJid], "remove");
        pendingKick.delete(jid);
        await reply("✅ Membro espulso correttamente.");
      } catch (error) {
        console.error("Errore kick:", error.message);
        await reply("❌ Espulsione non riuscita.");
      }
      break;
    }

    default:
      break;
  }
}

/* --------------------------- SERVER HTTP -------------------------- */

const PORT = Number(process.env.PORT) || 10000;

const server = createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", bot: BOT_NAME }));
    return;
  }

  if (req.url === "/") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("DRAIN BOT online ⚡");
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not found");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Server attivo sulla porta ${PORT}`);
});

/* ------------------------------ ARRESTO --------------------------- */

process.on("SIGTERM", () => {
  console.log("Arresto DRAIN BOT...");

  if (reconnectTimer) clearTimeout(reconnectTimer);

  closeSocket(sock);

  server.close(() => process.exit(0));
});

process.on("unhandledRejection", error => {
  console.error("Promise non gestita:", error);
});

/* ------------------------------- AVVIO ---------------------------- */

start().catch(error => {
  console.error("Errore avvio:", error);
});
