#!/bin/bash
# RODIVA: зашифрована резервна копія (база, фото, налаштування). Спершу закрийте вікно RODIVA.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
. scripts/ensure-node.sh
if ! rodiva_ensure_node; then
  read -r -n 1 -s -p "Натисніть будь-яку клавішу, щоб закрити вікно…"
  exit 1
fi
node scripts/backup.mjs create
echo ""
read -r -n 1 -s -p "Натисніть будь-яку клавішу, щоб закрити вікно…"
