# ClaudeBot

Più agenti Claude che lavorano in contemporanea su una cartella o una repository, con un'interfaccia minimal: a sinistra i gruppi (con i loro bot) e i bot standard, al centro la chat.

## Installazione (programma per Windows)

Serve Claude Code già collegato al tuo account (`claude` e poi `/login`, una volta sola): ClaudeBot usa quel login.

1. Apri `dist\ClaudeBot-Setup-1.0.0.exe` e segui l'installazione (non servono permessi di amministratore).
2. Avvia **ClaudeBot** dal collegamento sul desktop o dal menu Start.

Il programma non è firmato digitalmente: al primo avvio Windows può mostrare "Windows ha protetto il PC". Clicca **Ulteriori informazioni** e poi **Esegui comunque**.

I bot e le chat vengono salvati in `%APPDATA%\ClaudeBot\data`: restano anche se disinstalli o aggiorni il programma.

## Per chi modifica il codice

Serve [Node.js](https://nodejs.org) 20 o più recente; la prima volta `npm install`.

- `npm run app` (o doppio clic su `avvia.bat`): apre il programma senza installarlo.
- `npm run dist`: crea l'installatore in `dist\` (compila in una cartella temporanea fuori da iCloud).
- `npm start`: versione da browser, su http://localhost:3777 (dati in `data\` dentro il progetto).

## Cosa si può fare

- **Gruppi**: si lavora solo nei gruppi. Ogni gruppo ha una cartella condivisa, un **coordinatore** e i bot che scegli (anche nessuno: allora il coordinatore lavora da solo). Scrivi al gruppo e risponde il coordinatore, che divide il lavoro, assegna i compiti ai bot (che lavorano in parallelo), raccoglie i risultati, chiede correzioni se servono e ti riassume tutto. I compiti compaiono come schede nella chat del gruppo.
- **Bot standard**: li crei una volta, nella loro sezione della barra laterale, e li aggiungi ai gruppi che vuoi (dalla finestra del gruppo o da quella del bot). Ognuno ha un'icona (una forma geometrica con due occhi, di cui scegli forma e colore, oppure un'immagine tua), nome, descrizione facoltativa (il coordinatore la usa per scegliere a chi dare i compiti), modello (Opus, Sonnet, Haiku, Fable), permessi e istruzioni facoltative. Non hanno una cartella: lavorano in quella del gruppo, con una conversazione separata per ogni gruppo. Modificare un bot standard vale in tutti i suoi gruppi.
- **Chat dei bot nel gruppo**: sotto ogni gruppo, nella barra laterale, ci sono i suoi bot (la freccina li nasconde). Cliccandone uno vedi i compiti ricevuti e il lavoro fatto, e puoi scrivergli direttamente.
- **Ordine**: trascina gruppi e bot standard nella barra laterale per cambiarne l'ordine.
- **Intensità di ragionamento**: dal pulsante con le barrette nella barra di scrittura scegli Basso, Medio, Alto, Molto alto o Massimo, per ogni bot e per ogni coordinatore.
- **Utilizzo dell'account**: in basso a sinistra vedi quanto hai usato del tuo piano Claude nella sessione di 5 ore e nella settimana, con il tempo che manca all'azzeramento. Si aggiorna da solo; un clic lo aggiorna subito.
- **Permessi**, per bot:
  - *Chiedi prima di agire*: in chat compare una scheda con **Consenti** / **Nega** prima di modificare file o eseguire comandi.
  - *Modifiche automatiche*: modifica i file da solo, chiede solo per i comandi.
  - *Autonomia totale*: non chiede nulla. Usala solo su cartelle di cui hai una copia (per esempio una repo git).
- **Stop** ferma il turno in corso (nel gruppo anche i compiti assegnati); **Nuova conversazione** nel gruppo fa ripartire da zero coordinatore e bot, nella chat di un bot solo quel bot. I file non vengono toccati.
- Dalla versione 1.0: i bot esistenti diventano bot standard e restano nei loro gruppi; le loro vecchie chat individuali non compaiono più (i file restano in `data\chats`).

## Come è fatto

- `electron/main.js`: il programma desktop: finestra, icona, notifiche, scelta cartelle, conferma di chiusura se dei bot stanno lavorando.
- `lib/server.js`: server locale (Express + WebSocket) che il programma avvia al suo interno, raggiungibile solo da questo computer.
- `server.js`: avvio della versione da browser.
- `scripts/build-win.mjs`: crea l'installatore.
- `lib/agents.js`: esegue gli agenti con il [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) e dà al coordinatore gli strumenti `list_team`, `assign_task`, `wait_for_tasks`, `task_status`.
- `lib/engine.js`: sceglie il motore degli agenti: il Claude Code installato sul PC, che si aggiorna da solo e porta gli ultimi modelli, oppure quello incluso nell'SDK se il primo manca o è più vecchio.
- `lib/usage.js`: legge l'utilizzo del piano Claude (gli stessi dati del comando `/usage` di Claude Code; nell'SDK questa funzione è ancora sperimentale).
- `lib/store.js`: salva bot, gruppi e chat in `data/` (file JSON; la chat di un bot in un gruppo è `<gruppo>~<bot>.json`).
- `public/`: interfaccia (HTML, CSS e JavaScript senza build).

Variabili utili: `PORT` (porta della versione da browser, predefinita 3777), `CLAUDEBOT_DATA` (cartella dei dati), `npm run dev` per riavviare il server da browser a ogni modifica.

## Da sapere

- Gli agenti usano il tuo account di Claude Code: il lavoro di più bot in parallelo consuma i limiti d'uso più in fretta.
- Se due bot modificano lo stesso file nello stesso momento possono pestarsi i piedi: il coordinatore è istruito per evitarlo, ma sui progetti importanti lavora in una repo git.
