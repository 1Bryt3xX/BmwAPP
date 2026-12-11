#!/usr/bin/env bash
set -e

cd "$(dirname "$0")"

# Rende pubblica la porta 8765 su GitHub Codespaces (se gh CLI e' disponibile)
if [ -n "${CODESPACE_NAME:-}" ] && command -v gh >/dev/null 2>&1; then
  gh codespace ports visibility 8765:public -c "$CODESPACE_NAME" >/dev/null 2>&1 || true
fi

# Avvia in background se non e' gia' attivo
if pgrep -f "host-server/server.js" >/dev/null 2>&1; then
  echo "[codespace] host-server gia' attivo sulla porta 8765."
else
  nohup node server.js --port 8765 > /tmp/bmw-cloud-browser.log 2>&1 &
  sleep 2
fi

if [ -n "${CODESPACE_NAME:-}" ]; then
  DOMAIN="${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:-app.github.dev}"
  echo "================================================================"
  echo " BMW MGU CLOUD BROWSER ATTIVO SU GITHUB CODESPACES!"
  echo " URL da inserire in apps/cloud_gaming/config.js (CLOUD_URL):"
  echo "   https://${CODESPACE_NAME}-8765.${DOMAIN}"
  echo "================================================================"
fi
