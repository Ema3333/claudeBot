# ClaudeBot

Più agenti Claude che lavorano in contemporanea su una cartella o una repository, con un'interfaccia minimal: a sinistra i bot e i gruppi, al centro la chat.

## Installazione (programma per Windows)

Serve Claude Code già collegato al tuo account (`claude` e poi `/login`, una volta sola): ClaudeBot usa quel login.

1. Apri `dist\ClaudeBot-Setup-1.0.0.exe` e segui l'installazione (non servono permessi di amministratore).
2. Avvia **ClaudeBot** dal collegamento sul desktop o dal menu Start.

Il programma non è firmato digitalmente: al primo avvio Windows può mostrare "Windows ha protetto il PC". Clicca **Ulteriori informazioni** e poi **Esegui comunque**.

I bot e le chat vengono salvati in `%APPDATA%\ClaudeBot\data`: restano anche se disinstalli o aggiorni il programma.

## Usarlo dal telefono

I bot lavorano sempre sul computer (servono le sue cartelle e il login di Claude Code): il telefono è un telecomando per scrivere ai bot, seguire il lavoro, consentire o negare i permessi e fermarli.

1. Sul computer, in ClaudeBot, clicca l'icona del telefono in alto nella barra laterale, accanto alla scritta ClaudeBot (o il pulsante **Usa dal telefono** nella schermata di benvenuto), e attiva **Consenti l'accesso dal telefono**.
2. Inquadra il QR code con la fotocamera del telefono e apri il link. In alternativa apri nel browser del telefono l'indirizzo mostrato (es. `http://192.168.1.20:47778`) e scrivi il codice.
3. Per averlo come un'app: dal menu del browser (su iPhone dal tasto Condividi) scegli **Aggiungi a schermata Home**.

Il telefono resta collegato anche dopo aver chiuso il browser o riavviato ClaudeBot. Sul telefono l'interfaccia mostra una schermata alla volta: l'elenco dei bot e dei gruppi, oppure la chat (si torna indietro con la freccia o con il tasto Indietro del telefono). Le cartelle si scrivono a mano, perché **Sfoglia** aprirebbe la finestra sul computer.

Da sapere:
- Computer e telefono devono essere sulla stessa rete Wi-Fi, con il computer acceso e ClaudeBot aperto.
- La prima volta Windows può chiedere se consentire a ClaudeBot l'accesso alla rete: scegli *Reti private*. Se il telefono non si collega, controlla che in Windows la rete Wi-Fi sia impostata come *Privata* e che il firewall non blocchi ClaudeBot.
- Il collegamento non è cifrato (http): usalo sulla rete di casa, non su Wi-Fi pubblici. Il codice è come una password; **Cambia codice** scollega tutti i telefoni.
- L'accesso è spento finché non lo attivi; disattivandolo si chiude subito.
- Le notifiche di sistema non funzionano sul telefono (il browser le permette solo su siti https): il numero di permessi in attesa compare nel titolo della pagina.

## Per chi modifica il codice

Serve [Node.js](https://nodejs.org) 20 o più recente; la prima volta `npm install`.

- `npm run app` (o doppio clic su `avvia.bat`): apre il programma senza installarlo.
- `npm run dist`: crea l'installatore in `dist\` (compila in una cartella temporanea fuori da iCloud).
- `npm start`: versione da browser, su http://localhost:3777 (dati in `data\` dentro il progetto).

## Cosa si può fare

- **Bot**: ognuno ha un'icona (una forma geometrica con una faccia minimal, di cui scegli forma, colore e occhi, oppure un'immagine tua), nome, descrizione facoltativa, una cartella di lavoro, un modello (Opus, Sonnet, Haiku, Fable) e istruzioni personalizzate facoltative. Ogni bot ricorda la sua conversazione e lavora in parallelo agli altri.
- **Intensità di ragionamento**: dal pulsante con le barrette nella barra di scrittura scegli Basso, Medio, Alto, Molto alto o Massimo, per ogni bot e per ogni coordinatore.
- **Utilizzo dell'account**: in basso a sinistra vedi quanto hai usato del tuo piano Claude nella sessione di 5 ore e nella settimana, con il tempo che manca all'azzeramento. Si aggiorna da solo; un clic lo aggiorna subito.
- **Permessi**, per bot:
  - *Chiedi prima di agire*: in chat compare una scheda con **Consenti** / **Nega** prima di modificare file o eseguire comandi.
  - *Modifiche automatiche*: modifica i file da solo, chiede solo per i comandi.
  - *Autonomia totale*: non chiede nulla. Usala solo su cartelle di cui hai una copia (per esempio una repo git).
- **Gruppi**: scegli dei bot e una cartella condivisa. Scrivi al gruppo e risponde il **coordinatore**, che divide il lavoro, assegna i compiti ai membri (che lavorano in parallelo), raccoglie i risultati, chiede correzioni se servono e ti riassume tutto. I compiti compaiono come schede nella chat del gruppo; ogni bot mostra nella propria chat il compito ricevuto e il lavoro fatto.
- **Stop** ferma il turno in corso (in un gruppo anche i compiti assegnati); **Nuova conversazione** fa ripartire il bot da zero senza toccare i file.

## Come è fatto

- `electron/main.js`: il programma desktop: finestra, icona, notifiche, scelta cartelle, conferma di chiusura se dei bot stanno lavorando.
- `lib/server.js`: server locale (Express + WebSocket) che il programma avvia al suo interno, raggiungibile solo da questo computer.
- `server.js`: avvio della versione da browser.
- `scripts/build-win.mjs`: crea l'installatore.
- `lib/agents.js`: esegue gli agenti con il [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) e dà al coordinatore gli strumenti `list_team`, `assign_task`, `wait_for_tasks`, `task_status`.
- `lib/remote.js`: accesso dal telefono: secondo server sulla rete locale (porta 47778), acceso solo su richiesta, con codice segreto, QR code e pagina di collegamento.
- `lib/usage.js`: legge l'utilizzo del piano Claude (gli stessi dati del comando `/usage` di Claude Code; nell'SDK questa funzione è ancora sperimentale).
- `lib/store.js`: salva bot, gruppi e chat in `data/` (file JSON) e le impostazioni (accesso dal telefono) in `data/settings.json`.
- `public/`: interfaccia (HTML, CSS e JavaScript senza build).

Variabili utili: `PORT` (porta della versione da browser, predefinita 3777), `CLAUDEBOT_REMOTE_PORT` (porta per il telefono, predefinita 47778), `CLAUDEBOT_DATA` (cartella dei dati), `npm run dev` per riavviare il server da browser a ogni modifica.

## Da sapere

- Gli agenti usano il tuo account di Claude Code: il lavoro di più bot in parallelo consuma i limiti d'uso più in fretta.
- Se due bot modificano lo stesso file nello stesso momento possono pestarsi i piedi: il coordinatore è istruito per evitarlo, ma sui progetti importanti lavora in una repo git.
