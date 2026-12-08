# Cloud Browser (`apps/cloud_gaming`) — Client MGU Node 8

Client browser remoto leggero per **BMW iDrive 7 (MGU)** con compatibilità stretta **Node 8** (nessuna sintassi ES2020+, zero allocazioni dinamiche per frame nel decoder JPEG).

## Dove Configurare IP e Porta del Server

Apri [`config.js`](./config.js):

```js
var REMOTE_BROWSER_CONFIG = {
    SERVER_HOST: '192.168.43.1',   // Hotspot locale Android (Fase 1)
    SERVER_PORT: 8765,
    TAILSCALE_HOST: '100.64.0.1',  // Telefono Android a casa via Tailscale (Fase 2)
    ...
};
```

Puoi anche cambiare target direttamente in auto dal pulsante **Settings** (`Auto`, `Forza config.js`, `Hotspot Android`, `Tailscale Casa`, `PC Locale 127.0.0.1`) insieme a **Risoluzione JPEG**, **FPS** e **Qualità JPEG**.

## Mappatura Input (Viewport `1600×520`)

- **Touchscreen iDrive**: mappato proporzionalmente `0..1` -> `1600×520` con eventi `down`, `move` (trascinamento/swipe limitato a 25 Hz) e `up`.
- **Rotore iDrive** (ciclabile col tasto barra **`Rotore: Focus / Scroll / Gioco / Barra`**):
  - **Inclinazione N / S / E / O**: `ArrowUp`, `ArrowDown`, `ArrowRight`, `ArrowLeft`
  - **Pressione centrale (OK)**: `Enter` + click sull'elemento evidenziato
  - **Inclinazione lunga a sinistra / Pressione lunga / Tasto `Indietro`**: `Escape` + `history.back()` nel browser
  - **Rotazione ghiera**:
    - *Focus*: evidenzia link/pulsanti visibili nella pagina con bordo blu BMW
    - *Scroll*: scorre verticalmente la pagina (`mouseWheel`)
    - *Gioco*: invia `ArrowLeft` / `ArrowRight`
    - *Barra*: restituisce il rotore alle schede superiori e alla barra inferiore BMW
