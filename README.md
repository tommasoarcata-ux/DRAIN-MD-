# DRAIN BOT V1.0 — starter

Bot di gestione gruppi WhatsApp per uso personale. Usa una libreria non ufficiale:
WhatsApp/Meta non garantisce compatibilità e l'automazione può comportare limitazioni
dell'account. Collegare soltanto un account che controlli e usare il bot con il consenso
degli amministratori del gruppo.

## Requisiti
- Node.js compatibile con Baileys 6.7.18
- npm
- iSH/Alpine può avere limiti di compatibilità; se l'installazione fallisce, non forzare
  pacchetti binari casuali. Il progetto può essere eseguito su un ambiente Linux supportato.

## Installazione su iSH
```sh
apk update
apk add nodejs npm
node --version
npm --version
```

Se Node è disponibile:
```sh
mkdir -p drain-bot
cd drain-bot
# Copia qui i file del progetto
npm install
```

Modifica `config.js` e inserisci il tuo numero internazionale (solo cifre).
Poi avvia:
```sh
npm start
```
Scansiona il QR mostrato nel terminale da WhatsApp > Dispositivi collegati.
Non condividere mai la cartella `session`: contiene credenziali di accesso.

## Comandi
- `.menu`, `.ping`, `.alive`, `.groupinfo`
- `.tagall`, `.hidetag`
- `.antilink on|off`
- `.welcome on|off`
- `.warn @utente`
- `.kick @utente` poi `.confermakick` (richiede conferma)

Il bot deve essere amministratore per eliminare messaggi o rimuovere membri.
I comandi amministrativi sono riservati agli amministratori del gruppo.

## Non incluso
Nessun comando di espulsione di massa ("nuke"). Le rimozioni sono individuali,
con menzione, controlli dei permessi e conferma esplicita. Anti-call non è incluso
in questa prima versione: il supporto dipende dagli eventi effettivamente esposti
dalla libreria e va verificato prima di prometterlo.
