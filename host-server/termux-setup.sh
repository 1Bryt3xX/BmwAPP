#!/data/data/com.termux/files/usr/bin/sh
# termux-setup.sh - Setup completo per far girare il Browser Host su Android Termux
set -e

echo "=== 1/3 Aggiornamento pacchetti Termux ==="
pkg update -y

echo "=== 2/3 Installazione X11-repo, Chromium e Node.js ==="
pkg install -y x11-repo tur-repo || pkg install -y x11-repo
pkg install -y nodejs chromium

echo "=== 3/3 Acquisizione Wake-Lock (evita sospensione con schermo spento) ==="
termux-wake-lock || true

echo ""
echo "Setup completato! Avvia il server con:"
echo "  sh start-termux.sh"
