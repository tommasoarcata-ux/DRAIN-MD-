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

function jidNumber(jid = "") {
  return jid.split("@")[0].split(":")[0];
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

  const [userA, serverA] = a.split("@");
  const [userB, serverB] = b.split("@");

  return Boolean(
    userA &&
    userB &&
    serverA === serverB &&
    userA.split(":")[0] === userB.split(":")[0]
  );
}

function isOwner(jid) {
  return Boolean(config.ownerNumber) &&
    jidNumber(jid) === config.ownerNumber;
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
  const text = value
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
  return Boolean(participant?.admin || participant?.superadmin);
}


function isAdminParticipant(participant) {
  return Boolean(
    participant?.admin === "admin" ||
    participant?.admin === "superadmin" ||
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
      identities.some(identity => {
        if (identity === jid) return true;

        try {
          return Boolean(
            baileys.areJidsSameUser?.(identity, jid)
          );
        } catch {
          return false;
        }
      })
    );
  });
}

function findBotParticipant(metadata, sock) {
  return findParticipant(
    metadata,
    sock.user?.id,
    sock.user?.lid,
    sock.user?.phoneNumber,
    sock.user?.jid
  );
}


function findBotParticipant(metadata, sock) {
  const identities = [
    sock.user?.id,
    sock.user?.lid,
    sock.user?.phoneNumber,
    sock.user?.jid
  ].filter(Boolean);

  for (const identity of identities) {
    const participant = findParticipant(metadata, identity);
    if (participant) return participant;
  }

  return undefined;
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

async function start() {
  if (starting || loggedOut) return;

  starting = true;

  try {
    const { state, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    if (!state.creds.registered && pairingCodeRequested) {
      console.error("Sessione non registrata. Nessun nuovo codice automatico.");
      return;
    }

    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({
        level: process.env.LOG_LEVEL || "silent"
      }),
      markOnlineOnConnect: false
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", ({ connection, lastDisconnect }) => {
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

        scheduleReconnect();
      }
    });

    if (!state.creds.registered && !pairingCodeRequested) {
      if (!config.ownerNumber) {
        throw new Error(
          "Imposta OWNER_NUMBER con il numero internazionale (solo cifre)."
        );
      }

      pairingCodeRequested = true;

      try {
        await new Promise(resolve => setTimeout(resolve, 3000));

        const pairingCode =
          await sock.requestPairingCode(config.ownerNumber);

       console.log(
  "CODICE DI COLLEGAMENTO (NON CONDIVIDERE):",
  pairingCode
);
      } catch (error) {
        console.error(
          "Errore codice di collegamento:",
          error.message
        );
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

        const receivedAt = performance.now();
        const chat = msg.key.remoteJid;

        if (!chat) continue;

        const sender =
          msg.key.participant ?? msg.key.remoteJid;

        
const text = getText(msg).trim();

// ANTI-LINK: controllo prima dei comandi
if (
  isGroup(chat) &&
  groupSettings(chat).antilink &&
  containsLink(text)
) {
  try {
    const metadata = await sock.groupMetadata(chat);

    const bot = findBotParticipant(metadata, sock);

    const senderParticipant = findParticipant(
      metadata,
      sender,
      msg.key.participantAlt
    );

    // Gli amministratori possono inviare link
    if (isAdminParticipant(senderParticipant)) {
      // Continua con il normale controllo dei comandi
    } else {
      if (!isAdminParticipant(bot)) {
        console.warn("ANTI-LINK: il bot non è amministratore.");
      } else {
        await sock.sendMessage(chat, {
          delete: msg.key
        });

        await sock.sendMessage(chat, {
          text: "Link non consentito: messaggio rimosso."
        });
      }

      continue;
    }
  } catch (error) {
    console.error("ANTI-LINK ERROR:", error.message);
    continue;
  }
}

if (!text.startsWith(config.prefix)) {
```

Questo controllo copre anche i messaggi con link che iniziano con il prefisso dei comandi. Gli amministratori vengono esclusi dal filtro.

# 3. Cosa possiamo imparare dagli altri bot

Ho confrontato il comportamento atteso con la struttura di Baileys e ho cercato progetti open source analoghi.

- **Baileys ufficiale:** distingue gli identificativi PN e LID e prevede proprietà alternative per i partecipanti. È il riferimento più importante per sistemare i confronti. <Cite refs={["turn832686search1","turn832686search2","turn832686search9"]}/>
- **CCR BOT MD:** dichiara di avere comandi `kick` e `antilink`, ma il README da solo non basta per attribuirgli una specifica implementazione interna. <Cite refs={["turn204293search0"]}/>
- **Falcon-MD:** non ho trovato una versione del codice sufficientemente verificabile per attribuirgli un pattern preciso.

I pattern che adotterei sono:
1. Metadati aggiornati prima delle operazioni di moderazione.
2. Confronto tra identità principali e alternative, senza eliminare il suffisso del JID.
3. Verifica dei permessi sia quando viene richiesto il kick sia quando viene confermato.
4. Filtro link prima del dispatch dei comandi.
5. Estrazione del testo da tutti i tipi di messaggio supportati.

# 4. Come verificare le correzioni

Dopo aver modificato `index.js`, esegui questi test in un gruppo di prova:

| Test | Risultato atteso |
|---|---|
| `.kick @utente` da amministratore | Richiesta di conferma |
| `.kick @utente` da membro | Rifiutato |
| Kick senza bot amministratore | Rifiutato |
| Kick di un amministratore | Rifiutato |
| `.antilink on` | Anti-link attivo |
| `https://example.com` | Rilevato |
| `www.example.com` | Rilevato |
| `chat.whatsapp.com/...` | Rilevato |
| Link in didascalia di immagine | Rilevato |
| Link inviato da amministratore | Consentito |

Per controllare il formato degli identificativi, aggiungi temporaneamente questo log nel controllo dei partecipanti:

```js
console.log("PARTICIPANT DEBUG:", {
  addressingMode: metadata.addressingMode,
  sender,
  senderAlt: msg.key.participantAlt,
  participants: metadata.participants.map(p => ({
    id: p.id,
    lid: p.lid,
    admin: p.admin,
    isAdmin: p.isAdmin,
    isSuperAdmin: p.isSuperAdmin
  }))
});
```

Non pubblicare questi log: contengono identificativi degli utenti.

---

## Il prossimo passo

Ho già individuato i punti da modificare nel tuo `index.js`, ma non ho ancora applicato modifiche al repository.

**Possiamo procedere con una modifica mirata del branch `copilot/modernize-drain-md-node20`, lasciando invariati tutti gli altri comandi del bot.**
          if (
            isGroup(chat) &&
            groupSettings(chat).antilink &&
            /(https?:\/\/|www\.|chat\.whatsapp\.com\/)/i.test(text)
          ) {
            try {
              const metadata = await sock.groupMetadata(chat);

              const bot = findBotParticipant(metadata, sock);
              const senderMetadata = findParticipant(metadata, sender);

              if (
                isAdminParticipant(bot) &&
                !isAdminParticipant(senderMetadata)
              ) {
                await sock.sendMessage(chat, {
                  delete: msg.key
                });

                await sock.sendMessage(chat, {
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
          sock.sendMessage(
            chat,
            { text: body },
            { quoted: msg }
          );

        const isAdmin = async () => {
          if (!isGroup(chat)) return false;

          const metadata = await sock.groupMetadata(chat);

          return isAdminParticipant(
            findParticipant(metadata, sender)
          );
        };

        const botIsAdmin = async () => {
          if (!isGroup(chat)) return false;

          const metadata = await sock.groupMetadata(chat);

          const bot = findBotParticipant(metadata, sock);

          console.log("BOT ADMIN CHECK:", {
            found: Boolean(bot),
            admin: bot?.admin ?? false,
            superadmin: bot?.superadmin ?? false
          });

          return isAdminParticipant(bot);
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
                return reply("Usa questo comando in un gruppo.");
              }

              const metadata = await sock.groupMetadata(chat);

              await reply(
                `Nome: ${metadata.subject}\nMembri: ${metadata.participants.length}`
              );

              break;
            }

            case "tagall":
            case "hidetag": {
              if (!isGroup(chat)) {
                return reply("Solo nei gruppi.");
              }

              if (!(await isAdmin()) && !isOwner(sender)) {
                return reply("Solo amministratori.");
              }

              const metadata = await sock.groupMetadata(chat);

              const mentions =
                metadata.participants.map(p => p.id);

              const body =
                args.join(" ") || "Attenzione a tutti!";

              await sock.sendMessage(chat, {
                text: body,
                mentions
              });

              break;
            }

            case "antilink": {
              if (!isGroup(chat)) {
                return reply("Solo nei gruppi.");
              }

              if (!(await isAdmin()) && !isOwner(sender)) {
                return reply("Solo amministratori.");
              }

              const value = args[0]?.toLowerCase();

              if (!["on", "off"].includes(value)) {
                return reply(
                  "Uso: .antilink on oppure .antilink off"
                );
              }

              settings.antilink = value === "on";
              saveDB();

              await reply(`Anti-link ${value.toUpperCase()}.`);
              break;
            }

            case "welcome": {
              if (!isGroup(chat)) {
                return reply("Solo nei gruppi.");
              }

              if (!(await isAdmin()) && !isOwner(sender)) {
                return reply("Solo amministratori.");
              }

              const value = args[0]?.toLowerCase();

              if (!["on", "off"].includes(value)) {
                return reply(
                  "Uso: .welcome on oppure .welcome off"
                );
              }

              settings.welcome = value === "on";
              saveDB();

              await reply(`Welcome ${value.toUpperCase()}.`);
              break;
            }

            case "warn": {
              if (!isGroup(chat)) {
                return reply("Solo nei gruppi.");
              }

              if (!(await isAdmin()) && !isOwner(sender)) {
                return reply("Solo amministratori.");
              }

              const target = mentioned(msg)[0];

              if (!target) {
                return reply("Menziona una persona: .warn @utente");
              }

              settings.warns[target] =
                (settings.warns[target] || 0) + 1;

              saveDB();

              await sock.sendMessage(chat, {
                text:
                  `Avvertimento ${settings.warns[target]}/${config.warnLimit} per @${jidNumber(target)}.`,
                mentions: [target]
              });

              break;
            }

            
case "kick": {
  if (!isGroup(chat)) {
    return reply("Solo nei gruppi.");
  }

  const target = mentioned(msg)[0];

  if (!target) {
    return reply("Uso: .kick @utente");
  }

  const metadata = await sock.groupMetadata(chat);

  const requester = findParticipant(
    metadata,
    sender,
    msg.key.participantAlt
  );

  const bot = findBotParticipant(metadata, sock);

  if (!isAdminParticipant(requester) && !isOwner(sender)) {
    return reply("Solo amministratori.");
  }

  if (!isAdminParticipant(bot)) {
    return reply("Il bot non risulta amministratore.");
  }

  const targetMetadata = findParticipant(metadata, target);

  if (!targetMetadata) {
    return reply("Utente non trovato nel gruppo.");
  }

  if (isAdminParticipant(targetMetadata)) {
    return reply("Non posso rimuovere un amministratore.");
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
                return reply("Solo nei gruppi.");
              }

              if (!(await isAdmin()) && !isOwner(sender)) {
                return reply("Solo amministratori.");
              }

              const pending = pendingKick.get(chat);

              if (!pending || pending.expires < Date.now()) {
                pendingKick.delete(chat);
                return reply("Nessuna rimozione in attesa.");
              }

              if (pending.requester !== sender) {
                return reply("Solo chi ha richiesto il kick può confermarlo.");
              }

              if (!(await botIsAdmin())) {
                return reply("Il bot non risulta amministratore.");
              }

              try {
                await sock.groupParticipantsUpdate(
                  chat,
                  [pending.target],
                  "remove"
                );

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
    });
  } catch (error) {
    console.error("Avvio WhatsApp fallito:", error);
    scheduleReconnect();
  } finally {
    starting = false;
  }
}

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
