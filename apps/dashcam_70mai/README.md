# 70mai A810 DashCam (BMW iDrive 7 — Client Reale v2.0)

Client reale a **schermo intero (`chrome: false`)** per **BMW iDrive 7 (MGU)** dedicato alla **70mai A810**.

---

## ⚙️ Come Funziona Davvero (Zero Dati Finti)

1. **Ricerca Reale su Wi-Fi e USB (`api_client.js`)**:
   - Interroga la tua **70mai A810** all'indirizzo `http://192.168.0.1` (`/cgi-bin/getdevinfo.cgi`, `/sd/`, `/Normal/`, `/Event/`, `/Parking/`).
   - Se colleghi la scheda MicroSD (o la cam in modalità memoria di massa) alla presa **USB dell'auto**, scansiona automaticamente `/media`, `/mnt`, `/tmp/mnt` elencando tutti i veri file `.MP4` trovati.
   - Mostra lo stato reale di connessione (`CONNECTED_WIFI`, `CONNECTED_USB`, `AUTH_REQUIRED`, `DISCONNECTED`) senza simulare video finti.

2. **Decodifica Video Reale con `ffmpeg` (`video_player.js`)**:
   - Avvia `ffmpeg` per decodificare il flusso live **RTSP** (`rtsp://192.168.0.1:554/livestream/12` o `/liveRTSP/av4`) oppure i file `.MP4` in fotogrammi RGBA inviati direttamente a `mgu-renderd` (`setImage`).
   - **Nota tecnica importante sulla MGU**:
     - Per decodificare lo stream H.264/H.265 e gli MP4 a bordo serve il binario **`ffmpeg`** (x86_64 glibc 2.27 / static build) presente nel sistema (`/usr/bin/ffmpeg` o `/var/opt/mgu-renderd/ffmpeg`). Se `ffmpeg` non è presente, la schermata *Diagnostica A810* te lo segnala chiaramente, mentre puoi comunque consultare l'archivio file.
     - Sui firmware recenti della **70mai A810**, l'accesso Wi-Fi diretto potrebbe richiedere l'autorizzazione fisica sulla dash cam o i parametri di sessione dell'app ufficiale; in quel caso l'inserimento diretto della **MicroSD nell'adattatore USB** garantisce l'accesso immediato ai filmati `.MP4`.
