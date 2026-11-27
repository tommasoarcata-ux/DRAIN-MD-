# DRAIN BOT V1.1

Bot WhatsApp per la gestione di gruppi, basato su Node.js e Baileys. Baileys è una libreria non ufficiale: WhatsApp/Meta non garantisce compatibilità e l'automazione può comportare limitazioni dell'account. Collega soltanto un account che controlli e usa le funzioni di moderazione con il consenso degli amministratori.

## Requisiti

- Node.js 20 o superiore e npm, oppure Docker con Docker Compose.
- Per il funzionamento stabile, un volume/directory persistente montato in `/app/data` (o `DATA_DIR`).

## Avvio locale

```sh
npm install
cp .env.example .env
# Imposta OWNER_NUMBER nel file .env: prefisso internazionale e sole cifre.
npm start
```

Al primo avvio il codice di collegamento viene mostrato solo nel terminale. Inseriscilo in WhatsApp > Dispositivi collegati. Non pubblicare né condividere il codice, `.env`, o `data/session`: la sessione contiene credenziali d'accesso. Dopo il collegamento la sessione viene salvata in `data/session`; le impostazioni dei gruppi e gli avvertimenti sono in `data/database.json`.

## Deployment Docker Compose

```sh
cp .env.example .env
# Modifica .env e assegna OWNER_NUMBER
docker compose up -d --build
docker compose logs -f drain-bot
```

Compose crea il volume Docker nominato `drain-data` e lo monta in `/app/data`, dove Baileys salva la sessione in `/app/data/session` e il bot salva le impostazioni in `/app/data/database.json`. Il volume resta disponibile tra riavvii e ricreazioni del container. Non usare `docker compose down -v` se vuoi conservare i dati: l'opzione `-v` elimina il volume. Per backup, esegui il backup del volume Docker e proteggilo come credenziale. Non eseguire più repliche contemporaneamente usando la stessa sessione.

## Hosting gratuito: cosa è realistico

Ho verificato le opzioni in base ai requisiti più importanti per questo bot: processo Node.js di lunga durata, sessione su disco persistente e nessuna carta/costo. Non ho trovato una soluzione cloud gratuita che possa essere raccomandata come garantita per tutti e tre i requisiti:

- **Render Free**: filesystem effimero e servizi che possono andare in sleep; il disco persistente non è incluso nel piano gratuito. Non è adatto a conservare la sessione WhatsApp.
- **Koyeb Free**: l'istanza gratuita non dà una garanzia documentata di volume persistente; storage e condizioni del piano vanno ricontrollati nel pannello prima del deployment. Non fare affidamento sul filesystem locale per la sessione.
- **Oracle Cloud Always Free**: offre VM e storage persistente in alcuni limiti, ma la registrazione richiede carta di pagamento/credito per verifica; quindi non soddisfa il vincolo “senza carta”.

I limiti e i piani possono cambiare. Documentazione: [Render free services](https://render.com/docs/free), [Render persistent disks](https://render.com/docs/disks), [Koyeb pricing FAQ](https://www.koyeb.com/docs/faqs/pricing), [Oracle Cloud Free Tier FAQ](https://www.oracle.com/cloud/free/faq/).

**Alternativa a costo zero, senza carta:** esegui il container su un computer o server che già possiedi e tieni acceso, con backup della directory/volume `data`. Un cloud provider può essere usato soltanto se confermi personalmente che il piano corrente include storage persistente e non sospende il worker; non aggirare le sospensioni con ping automatici. Questa configurazione Docker è portabile ma non crea un account cloud né garantisce hosting gratuito.

Non usare GitHub Actions come processo di hosting permanente.

## Comandi disponibili

- `.menu`, `.help`, `.ping`, `.alive`, `.groupinfo`
- `.tagall`, `.hidetag`
- `.antilink on|off`
- `.welcome on|off`
- `.warn @utente`
- `.kick @utente`, poi `.confermakick` entro 30 secondi

I comandi amministrativi sono riservati agli amministratori del gruppo (o al proprietario configurato); il bot deve avere i permessi necessari. `.hidetag` mantiene il comportamento già presente nel progetto: invia il testo e menziona i membri del gruppo.

Non sono inclusi comandi di espulsione di massa o anti-call: non erano presenti nel progetto. Le rimozioni sono individuali e richiedono conferma. Gli avvertimenti vengono conteggiati e mostrati; non rimuovono automaticamente l'utente.

## Configurazione

| Variabile | Descrizione | Default |
|---|---|---|
| `OWNER_NUMBER` | Numero internazionale del proprietario, solo cifre; richiesto per il primo pairing | — |
| `BOT_PREFIX` | Prefisso dei comandi | `.` |
| `BOT_NAME` | Nome mostrato nel menu | `DRAIN BOT` |
| `WARN_LIMIT` | Soglia mostrata nel conteggio avvertimenti | `3` |
| `DATA_DIR` | Directory per sessione e database | `./data` |
| `LOG_LEVEL` | Livello log Pino | `silent` |

Esegui `npm run check` per verificare la sintassi JavaScript.
