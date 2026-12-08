#!/data/data/com.termux/files/usr/bin/sh
# start-termux.sh - Avvia il server Browser Remoto in background/foreground su Termux Android
cd "$(dirname "$0")"
termux-wake-lock 2>/dev/null || true
echo "Avvio BMW Remote Browser Host su porta 8765..."
echo "Suggerimento Hotspot Android: l'IP tipico del telefono e' 192.168.43.1 (o controlla con: ip -4 addr)"
exec node server.js "$@"

