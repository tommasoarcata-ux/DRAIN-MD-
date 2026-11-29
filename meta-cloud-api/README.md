DRAIN-MD – Meta Cloud API

Versione 1.0.0

Requisiti

* Node.js 20 o superiore
* Account e configurazione WhatsApp Business Platform su Meta

Installazione

1. Entra nella cartella meta-cloud-api.
2. Esegui npm install.
3. Copia .env.example in .env.
4. Inserisci le variabili richieste nel file .env.
5. Avvia con npm start.

Webhook

* GET /webhook: verifica Meta
* POST /webhook: ricezione messaggi
* GET /health: controllo server

Comandi

* .ping
* .alive
* .help

Questa versione risponde ai messaggi individuali. Non supporta ancora la moderazione dei gruppi.

Non pubblicare mai token o segreti nel repository.
