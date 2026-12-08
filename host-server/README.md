# BMW Remote Browser Host Server (`host-server`)

Server browser headless **1600×520** progettato per trasmettere siti web completi (incluso **AirConsole ufficiale** con catalogo completo, YouTube, Google, portali Cloud Gaming) verso il client MGU `apps/cloud_gaming` su BMW iDrive 7.

---

## 1. Test Immediato su PC Windows (con `emu.js` su porta `8077`)

Non serve installare pacchetti `npm` aggiuntivi se sul PC hai già **Google Chrome** o **Microsoft Edge** (rilevati automaticamente via Chrome DevTools Protocol; in alternativa puoi usare `--playwright` se hai Playwright installato).

Apri **due terminali** nella cartella `bmwcloud\app`:

**Terminale 1 — Avvia il Server Browser Remoto (porta `8765`):**
```powershell
node host-server/server.js
```
*(Opzionale: apri `http://127.0.0.1:8765` per vedere la dashboard diagnostica del server).*

**Terminale 2 — Avvia l'Emulatore iDrive 7 (porta `8077`):**
```powershell
node kit/tools/emu.js cloud_gaming --port 8077
```
Poi apri nel browser del PC **`http://localhost:8077`**:
- In modalità `Auto`, il client su `emu.js` punta automaticamente a `127.0.0.1:8765`.
- Clicca/trascina sullo schermo `1600×520` per testare il touch proporzionale, oppure usa i controlli del rotore iDrive nell'emulatore.

---

## 2. Fase 1 — Telefono Android in Auto (Termux + Hotspot Wi-Fi)

1. Installa **Termux** (da F-Droid / GitHub ufficiale) sul tuo telefono Android principale.
2. Copia la cartella `host-server/` sul telefono (es. in `~/host-server`) ed esegui una sola volta:
   ```sh
   cd ~/host-server
   sh termux-setup.sh
   ```
3. Attiva l'**Hotspot Wi-Fi** del telefono e collega il Wi-Fi della BMW all'hotspot.
4. Avvia il server in background/foreground con Wake-Lock attivo:
   ```sh
   sh start-termux.sh
   ```
5. Verifica l'IP del telefono sull'interfaccia hotspot con `ip -4 addr` (su Android è tipicamente **`192.168.43.1`**, già preimpostato in `apps/cloud_gaming/config.js`!).

---

## 3. Fase 2 — Secondo Telefono Android Fisso a Casa (Tailscale / WireGuard)

1. Sul telefono Android lasciato a casa (collegato a corrente e Wi-Fi fibra), avvia Termux con `sh start-termux.sh` e attiva **Tailscale** (o WireGuard).
2. Annota l'IP Tailscale del telefono di casa (es. `100.85.12.34`).
3. Apri [`apps/cloud_gaming/config.js`](../apps/cloud_gaming/config.js) e imposta:
   ```js
   TAILSCALE_HOST: '100.85.12.34',
   ```
   *(oppure mettilo direttamente in `SERVER_HOST`).*
4. Sull'auto, dal menu **Settings** dell'app *Cloud Browser*, seleziona:
   - **Host server remoto**: `Tailscale Casa`
   - **Risoluzione stream JPEG**: `800 x 260` o `1200 x 390`
   - **Limite FPS**: `10 FPS` o `15 FPS`
   - **Qualità JPEG**: `40%` o `58%`
   Se la copertura mobile cade in galleria, il client MGU riprova automaticamente a riconnettersi ogni 1.2–5 secondi appena torna il segnale.

