#!/usr/bin/env bash
# RODIVA: запуск на Linux (./RODIVA-Linux.sh або двічі клацніть → «Запустити в терміналі»). Node.js за потреби завантажиться сам.
cd "$(dirname "$0")" || exit 1
. scripts/ensure-node.sh
rodiva_ensure_node || exit 1
exec node scripts/launch.mjs
