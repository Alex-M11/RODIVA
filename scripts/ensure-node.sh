# shellcheck shell=bash
# RODIVA: перевіряє Node.js 22.12+; якщо його немає — завантажує портативний у runtime/node
# (офіційний архів nodejs.org, перевірка SHA-256 за SHASUMS256.txt; дзеркало — змінна RODIVA_NODE_MIRROR).
# Підключається з RODIVA-*.command / RODIVA-*.sh через «.»; змінює PATH поточного вікна. Код 1 — Node.js недоступний.
rodiva_node_ok() {
  command -v node >/dev/null 2>&1 &&
    node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=12)?0:1)" >/dev/null 2>&1
}
rodiva_fetch() { # URL [файл]
  if command -v curl >/dev/null 2>&1; then
    if [ -n "$2" ]; then curl -fsSL -o "$2" "$1"; else curl -fsSL "$1"; fi
  elif command -v wget >/dev/null 2>&1; then
    if [ -n "$2" ]; then wget -q -O "$2" "$1"; else wget -q -O - "$1"; fi
  else
    echo "  Немає curl чи wget для завантаження." >&2; return 1
  fi
}
rodiva_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}
rodiva_get_node() {
  local os arch base line hash file tmp
  case "$(uname -s)" in Darwin) os=darwin ;; Linux) os=linux ;; *) echo "  Невідома система: $(uname -s)" >&2; return 1 ;; esac
  case "$(uname -m)" in x86_64|amd64) arch=x64 ;; arm64|aarch64) arch=arm64 ;; *) echo "  Невідомий процесор: $(uname -m)" >&2; return 1 ;; esac
  base="${RODIVA_NODE_MIRROR:-https://nodejs.org/dist/latest-v22.x/}"
  case "$base" in */) ;; *) base="$base/" ;; esac
  echo ""
  echo "  Node.js не знайдено — завантажую портативну версію для RODIVA (≈ 30–50 МБ, лише перший раз)…"
  line="$(rodiva_fetch "${base}SHASUMS256.txt" | grep -E "^[0-9a-f]{64}  node-v22\.[0-9]+\.[0-9]+-${os}-${arch}\.tar\.gz$" | head -n 1)" || return 1
  [ -n "$line" ] || { echo "  У списку ${base} немає Node.js 22 для ${os}-${arch}." >&2; return 1; }
  hash="${line%% *}"; file="${line##* }"
  tmp="$(mktemp -d)" || return 1
  echo "  ${file}"
  if ! rodiva_fetch "${base}${file}" "$tmp/$file"; then rm -rf "$tmp"; return 1; fi
  if [ "$(rodiva_sha256 "$tmp/$file")" != "$hash" ]; then
    echo "  Контрольна сума архіву не збігається — завантаження пошкоджене або підмінене. Спробуйте ще раз." >&2
    rm -rf "$tmp"; return 1
  fi
  tar -xzf "$tmp/$file" -C "$tmp" || { rm -rf "$tmp"; return 1; }
  mkdir -p runtime && rm -rf runtime/node && mv "$tmp/${file%.tar.gz}" runtime/node || { rm -rf "$tmp"; return 1; }
  rm -rf "$tmp"
  echo "  Готово: ${file%.tar.gz} (перевірено SHA-256)."
}
rodiva_ensure_node() {
  [ -x "$PWD/runtime/node/bin/node" ] && export PATH="$PWD/runtime/node/bin:$PATH"
  rodiva_node_ok && return 0
  if rodiva_get_node; then
    export PATH="$PWD/runtime/node/bin:$PATH"
    rodiva_node_ok && return 0
  fi
  echo ""
  echo "  Не вдалося підготувати Node.js автоматично (інтернет потрібен лише для першого запуску)."
  echo "  Можна встановити Node.js 22 LTS вручну: https://nodejs.org/uk/download — і знову відкрити RODIVA."
  echo ""
  return 1
}
