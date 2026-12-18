# Auscultrix su Alexa

Skill personalizzata, in italiano. Si apre con «Alexa, apri il mio diario sonoro».

1. Alexa chiede «Come stai, davvero?». Si risponde con un'etichetta del pannello (sto alla grande, un po' giù, ansioso, stanco, motivato, rilassato) o con parole proprie.
2. Il motore dell'estensione legge l'umore: `lib/mood.js`, il profilo locale (`lib/user-model.js`) e il controllo di sicurezza (`lib/safety.js`). Alexa dice l'insight, come il pannello.
3. Poi chiede «Vuoi un paesaggio sonoro o della musica?».
   - **Paesaggio sonoro.** È il paesaggio generativo del pannello (`lib/soundscape.js` e `lib/soundscape-audio.js`), registrato con le impostazioni predefinite del pannello: 20 minuti, stanza, vento, dissolvenza. C'è una registrazione per ogni etichetta. Per le parole libere si usa quella più vicina nel piano umore–energia. Il volume è portato a −20 LUFS; il pannello suona a circa −28.
   - **Musica.** È la playlist dell'estensione, con lo stesso motore, sulla collezione «Le solite care»: brani che ti piacciono più il corpus curato. La suona Spotify sull'Echo del proprietario, tramite Spotify Connect (`bot/alexa/spotify.mjs`). I brani senza ID Spotify si cercano per artista e titolo; in una prova ne sono stati trovati 39 su 40. Servono Spotify Premium e Spotify collegato all'app Alexa. Se Spotify non vede l'Echo, basta dire una volta «Alexa, riproduci Spotify».
4. In caso di crisi, Alexa dà prima gli stessi numeri del pannello, cioè Telefono Amico e il 112, e non fa partire niente da sola.

Le parole dette servono solo per rispondere e non vengono salvate. Per persona restano gli stessi numeri che l'estensione tiene sul computer, più lo stato del lettore. Si possono chiedere («cosa ricordi di me») e cancellare («cancella i miei dati»).

## Dove gira

- **Endpoint:** `https://bot.echoclips.com/alexa`. È lo stesso servizio Render del bot Telegram (`bot/telegram/server.mjs` e `bot/alexa/`). Ogni richiesta viene verificata come Amazon richiede (`bot/alexa/verify.mjs`).
- **Audio:** `https://bot.echoclips.com/audio/<etichetta>.mp3`. I file stanno in una release GitHub. Render li scarica in fase di build (`tools/alexa/fetch-audio.mjs`) e ne controlla lo SHA-256 (`alexa/audio-manifest.json`).
- **Servizio sveglio:** `.github/workflows/keep-awake.yml` fa un ping ogni 10 minuti, così il servizio gratuito resta sveglio. Alexa aspetta al massimo 8 secondi.

## Rifare le registrazioni

```bash
node tools/alexa/render-server.mjs 5191
```

Poi apri in Chrome `http://127.0.0.1:5191/tools/alexa/render.html?auto=` e, quando il titolo della pagina diventa DONE:

```bash
sh tools/alexa/encode.sh
```

## Variabili su Render

- `ALEXA_SKILL_ID`: l'ID della skill. Con questa variabile si accettano solo le richieste di questa skill.
- `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` e `SPOTIFY_REFRESH_TOKEN` servono per la musica sull'Echo. Il token si crea una volta sola con `node tools/alexa/spotify-auth.mjs`, che chiede solo due permessi: vedere i dispositivi e far partire la riproduzione. Senza queste variabili, «musica» ripiega sul paesaggio sonoro.
