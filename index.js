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
  fetchLatestWaWebVersion
} = baileys;

if (typeof makeWASocket !== "function") {
  throw new Error("Impossibile trovare makeWASocket.");
}

const DATA_DIR = config.dataDir || "./data";
const PREFIX = config.prefix || ".";
const BOT_NAME = config.botName || "DRAIN BOT";
const WARN_LIMIT = Number(config.warnLimit) || 3;

fs.mkdirSync(DATA_DIR, { recursive: true });

const AUTH_DIR = path.join(DATA_DIR, "session");
const DB_FILE = path.join(DATA_DIR, "database.json");

function loadDB() {
  if (!fs.existsSync(DB_FILE)) {
    return { groups: {} };
  }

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
let startPromise = null;
let pendingStart = false; // Previene l'avvio di socket paralleli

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
  db.groups[jid] ??= {};

  const settings = db.groups[jid];

  settings.antilink ??= false;
  settings.welcome ??= false;
  settings.welcomeText ??= "Benvenuto/a @user nel gruppo!";
  settings.warns ??= {};
  settings.rules ??= "Regole non ancora impostate.";
  settings.night ??= false;
  settings.filters ??= [];

  return settings;
}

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
  const ownerNumber = String(config.ownerNumber || "").replace(/\D/g, "");
  return Boolean(ownerNumber) && jidNumber(jid) === ownerNumber;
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
    content.documentMessage?.caption ??
    ""
  );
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

function mentioned(msg) {
  const content =
    baileys.normalizeMessageContent?.(msg.message) ??
    msg.message ??
    {};

  return content.extendedTextMessage?.contextInfo?.mentionedJid ?? [];
}

function isGroup(jid) {
  return Boolean(jid?.endsWith("@g.us"));
}

function isAdminParticipant(participant) {
  return Boolean(
    participant?.admin === "admin" ||
    participant?.admin === "superadmin" ||
    participant?.admin === true ||
    participant?.superadmin ||
    participant?.isAdmin ||
    participant?.isSuperAdmin
  );
}

function findParticipant(metadata, ...jids) {
  if (!metadata?.participants) return undefined;

  const wanted = jids.filter(Boolean);

  return metadata.participants.find(participant => {
    const identities = [
      participant.id,
      participant.jid,
      participant.lid,
      participant.phoneNumber
    ].filter(Boolean);

    return wanted.some(jid =>
      identities.some(identity => sameJid(identity, jid))
    );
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

function scheduleReconnect() {
  if (reconnectTimer || loggedOut) return;

  const delay = Math.min(1000 * (2 ** reconnectAttempts), 60000);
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

async function start() {
  if (loggedOut) return;

  // Se start() è già in esecuzione, mettiamo in coda un nuovo avvio
  if (startPromise) {
    pendingStart = true;
    return startPromise;
  }

  startPromise = (async () => {
    starting = true;

    try {
      fs.mkdirSync(AUTH_DIR, { recursive: true });

      const { state, saveCreds } =
        await useMultiFileAuthState(AUTH_DIR);

      let version;

      try {
        const latest = await fetchLatestWaWebVersion();
        version = latest.version;

        console.log(
          "Versione WhatsApp Web:",
          version.join(".")
        );
        console.log("Versione aggiornata:", latest.isLatest);
      } catch (error) {
        console.error(
          "Versione WhatsApp non recuperata:",
          error.message
        );
        throw new Error("Impossibile recuperare la versione di WhatsApp Web.");
      }

      sock = makeWASocket({
        version: version,
        auth: state,
        logger: pino({ level: "silent" }),
        browser: ["Mac OS", "Chrome", "14.4.1"],
        printQRInTerminal: false,
        generateHighQualityLinkPreview: false,
        markOnlineOnConnect: false,
        syncFullHistory: false
      });

      const currentSock = sock;

      currentSock.ev.on("creds.update", async () => {
        try {
          await saveCreds();
          console.log("Credenziali salvate correttamente su disco.");
        } catch (error) {
          console.error("Errore salvataggio credenziali:", error.message);
        }
      });

      currentSock.ev.on("connection.update", update => {
        const { connection, lastDisconnect } = update;

        if (connection === "connecting") {
          console.log("Connessione a WhatsApp in corso...");
        }

        if (connection === "open") {
          reconnectAttempts = 0;
          pairingCodeRequested = false;

          console.log(`${BOT_NAME} connesso a WhatsApp.`);
        }

        if (connection === "close") {
          const statusCode =
            lastDisconnect?.error?.output?.statusCode;

          const errorMessage =
            lastDisconnect?.error?.message || "Nessun dettaglio disponibile";

          console.log("Connessione chiusa:", statusCode);
          console.log("Dettaglio connessione:", errorMessage);

          try {
            currentSock.end?.(new Error("Reconnect"));
          } catch {}

          const isRegistered = Boolean(state.creds?.registered);

          // Se non siamo ancora registrati, 401 o 408 significano
          // solo che il tentativo di pairing è fallito. Resettiamo il flag
          // per permettere al bot di generare un NUOVO codice.
          if (
            !isRegistered &&
            (statusCode === 408 ||
             statusCode === 401 ||
             statusCode === DisconnectReason.timedOut)
          ) {
            console.log(
              "Tentativo di pairing fallito. Genero un nuovo codice al prossimo avvio..."
            );
            pairingCodeRequested = false;
            scheduleReconnect();
            return;
          }

          if (statusCode === DisconnectReason.loggedOut) {
            loggedOut = true;
            console.error(
              "Sessione WhatsApp non più valida. Serve una nuova associazione."
            );
            return;
          }

          if (statusCode === DisconnectReason.restartRequired) {
            console.log("Restart required (515): riconnessione immediata...");
            // Chiamiamo start() direttamente. Se startPromise è attivo,
            // questa chiamata verrà messa in coda (pendingStart = true)
            // e gestita appena il finally del ciclo corrente si chiude.
            start().catch(error => {
              console.error("Riconnessione 515 fallita:", error.message);
              scheduleReconnect();
            });
            return;
          }

          if (!isRegistered) {
            pairingCodeRequested = false;
          }

          scheduleReconnect();
        }
      });

      if (
        !state.creds.registered &&
        config.ownerNumber &&
        !pairingCodeRequested
      ) {
        try {
          console.log("Preparazione codice di collegamento...");

          await new Promise(resolve =>
            setTimeout(resolve, 3000)
          );

          if (sock !== currentSock) return;

          const number = String(config.ownerNumber)
            .replace(/\D/g, "");

          if (!number) {
            throw new Error("ownerNumber non valido in config.js");
          }

          const code =
            await currentSock.requestPairingCode(number);

          pairingCodeRequested = true;

          // Stampa il codice nei log di Render, essenziale per il piano gratuito
          console.log("====================================================");
          console.log("👉 CODICE DI COLLEGAMENTO WHATSAPP:", code);
          console.log("👉 Inseriscilo nell'app WhatsApp sul tuo dispositivo.");
          console.log("====================================================");

        } catch (error) {
          pairingCodeRequested = false;

          console.error(
            "Richiesta codice di collegamento fallita:",
            error.message
          );
        }
      }

      currentSock.ev.on(
        "messages.upsert",
        async ({ messages, type }) => {
          if (type !== "notify") return;

          for (const msg of messages) {
            try {
              await handleMessage(msg);
            } catch (error) {
              console.error(
                "Errore gestione messaggio:",
                error
              );
            }
          }
        }
      );

      currentSock.ev.on(
        "group-participants.update",
        async update => {
          try {
            await handleParticipantsUpdate(update);
          } catch (error) {
            console.error(
              "Errore aggiornamento gruppo:",
              error
            );
          }
        }
      );

    } catch (error) {
      console.error("Errore avvio bot:", error);
      scheduleReconnect();

    } finally {
      starting = false;
      startPromise = null;

      // Se durante l'esecuzione è stato richiesto un altro avvio
      // (es. per un errore 515), lo avviamo ORA che il precedente è terminato.
      if (pendingStart) {
        pendingStart = false;
        console.log("Riconnessione in coda rilevata. Avvio il nuovo ciclo...");
        start().catch(error => {
          console.error("Errore riconnessione in coda:", error.message);
          scheduleReconnect();
        });
      }
    }
  })();

  return startPromise;
}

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
    const welcomeText = settings.welcomeText.replace(
      /@user/g,
      `@${jidNumber(participant)}`
    );

    await sendText(
      id,
      welcomeText,
      { mentions: [participant] }
    );
  }
}

async function handleMessage(msg) {
  if (!msg.message || msg.key.fromMe) return;

  const jid = msg.key.remoteJid;
  if (!jid || jid === "status@broadcast") return;

  const group = isGroup(jid);
  const sender =
    msg.key.participant ??
    msg.key.participantAlt ??
    jid;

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

  const senderIsAdmin =
    group && isAdminParticipant(senderParticipant);

  const botIsAdmin =
    group && isAdminParticipant(botParticipant);

  const settings = group ? groupSettings(jid) : null;

  // NIGHT MODE
  if (
    group &&
    settings.night &&
    !senderIsAdmin &&
    !isOwner(sender)
  ) {
    if (botIsAdmin) {
      try {
        await sock.sendMessage(jid, {
          delete: msg.key
        });
      } catch (error) {
        console.error("Errore night mode:", error.message);
      }
    }

    return;
  }

  // ANTILINK
  if (
    group &&
    settings.antilink &&
    containsLink(text) &&
    !senderIsAdmin &&
    !isOwner(sender)
  ) {
    if (botIsAdmin) {
      try {
        await sock.sendMessage(jid, {
          delete: msg.key
        });

        await sendText(
          jid,
          `⚠️ @${jidNumber(sender)}, i link non sono consentiti!`,
          { mentions: [sender] }
        );
      } catch (error) {
        console.error("Errore anti-link:", error.message);
      }
    } else {
      console.log(
        "Anti-link: il bot non è amministratore, impossibile eliminare il messaggio."
      );
    }

    return;
  }

  if (!text.startsWith(PREFIX)) return;

  const args = text.slice(PREFIX.length).trim().split(/\s+/);
  const command = (args.shift() || "").toLowerCase();

  if (!command) return;

  const reply = async message => {
    await sendText(jid, message, {
      quoted: msg
    });
  };

  const requireGroup = async () => {
    if (!group) {
      await reply("❌ Questo comando funziona solo nei gruppi.");
      return false;
    }

    return true;
  };

  const requireAdmin = async () => {
    if (!group) {
      await reply("❌ Questo comando funziona solo nei gruppi.");
      return false;
    }

    if (!senderIsAdmin && !isOwner(sender)) {
      await reply("❌ Devi essere amministratore del gruppo.");
      return false;
    }

    return true;
  };

  const requireBotAdmin = async () => {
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
`${config.botName} — BOT WHATSAPP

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
┃ .del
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
      const startTime = performance.now();

      await sendText(jid, "Calcolo ping...", {
        quoted: msg
      });

      const elapsed = (performance.now() - startTime).toFixed(2);

      await sendText(jid, `.PONG ${elapsed}ms ⚡️`);
      break;
    }

    case "alive": {
      await reply(
        ` ${BOT_NAME} è online!\nVersione: V.01 Beta`
      );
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
Warn: ${config.warnLimit}
Regole: ${settings.rules}`
      );
      break;
    }

    case "info":
    case "id":
    case "groupinfo": {
      if (!(await requireGroup())) break;

      const freshMetadata = await getGroupMetadata(jid);

      if (!freshMetadata) {
        await reply("❌ Non riesco a recuperare le informazioni del gruppo.");
        break;
      }

      await reply(
        `ℹ️ INFO GRUPPO

Nome: ${freshMetadata.subject}
ID: ${freshMetadata.id}
Membri: ${freshMetadata.participants.length}`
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
      if (!(await requireGroup())) break;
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
        settings.filters = settings.filters.filter(item => item !== normalized);
        saveDB();
        await reply("✅ Parola filtrata rimossa.");
      }

      break;
    }

    case "rules": {
      if (!(await requireGroup())) break;

      await reply(
        `📜 REGOLE DEL GRUPPO\n\n${settings.rules}`
      );
      break;
    }

    case "link": {
      if (!(await requireGroup())) break;
      if (!(await requireAdmin())) break;

      try {
        const inviteCode = await sock.groupInviteCode(jid);
        await reply(`🔗 Link del gruppo:\nhttps://chat.whatsapp.com/${inviteCode}`);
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

      const freshMetadata = await getGroupMetadata(jid);
      if (!freshMetadata) break;

      const mentions = freshMetadata.participants
        .map(participant => participant.id)
        .filter(Boolean);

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

    case "warn": {
      if (!(await requireAdmin())) break;

      const target = mentioned(msg)[0];

      if (!target) {
        await reply("Menziona un utente: .warn @utente");
        break;
      }

      settings.warns[target] =
        (settings.warns[target] || 0) + 1;

      saveDB();

      await sendText(
        jid,
        `⚠️ @${jidNumber(target)} ha ricevuto un avvertimento (${settings.warns[target]}/${WARN_LIMIT}).`,
        { mentions: [target] }
      );
      break;
    }

    case "kick": {
      if (!(await requireAdmin())) break;
      if (!(await requireBotAdmin())) break;

      const targetMention = mentioned(msg)[0];

      if (!targetMention) {
        await reply("Menziona chi vuoi espellere: .kick @utente");
        break;
      }

      const freshMetadata = await getGroupMetadata(jid);
      if (!freshMetadata) break;

      const target = findParticipant(freshMetadata, targetMention);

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

      await reply(
        "Confermi l'espulsione? Scrivi .confermakick entro 30 secondi."
      );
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

      const freshMetadata = await getGroupMetadata(jid);
      if (!freshMetadata) break;

      const target = findParticipant(freshMetadata, pending.target);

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

      await sock.groupParticipantsUpdate(
        jid,
        [targetJid],
        "remove"
      );

      pendingKick.delete(jid);
      await reply("✅ Membro espulso correttamente.");
      break;
    }

    default:
      break;
  }
}

// SERVER HTTP PER RENDER
const PORT = Number(process.env.PORT) || 3000;

const server = createServer((req, res) => {
  if (req.url === "/") {
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8"
    });
    res.end("DRAIN BOT online ⚡");
    return;
  }

  res.writeHead(404, {
    "Content-Type": "text/plain; charset=utf-8"
  });
  res.end("Not found");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Server attivo sulla porta ${PORT}`);
});

// GESTIONE ARRESTO
process.on("SIGTERM", () => {
  console.log("Arresto DRAIN BOT...");

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
  }

  try {
    sock?.end?.(new Error("Server in arresto."));
  } catch (error) {
    console.error("Errore chiusura WhatsApp:", error.message);
  }

  server.close(() => {
    process.exit(0);
  });
});

// AVVIO BOT
start().catch(error => {
  console.error("Errore avvio:", error);
});
