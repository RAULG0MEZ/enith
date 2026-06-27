#!/usr/bin/env bash
#
# setup-gimbal.sh — Instala y arranca el "puente del gimbal" para que Enith pueda
# GIRAR físicamente tu Insta360 Link en macOS.
#
# macOS no deja que una app web/Electron mueva el motor del Link directamente, así
# que se usa un pequeño daemon nativo (community: jfwoods/insta360link-controller)
# que escribe los registros UVC vía IOKit y expone un WebSocket JSON en el puerto
# 9000 — exactamente lo que Enith ya sabe hablar.
#
# Uso:  bash scripts/setup-gimbal.sh
#
set -e

REPO="https://github.com/jfwoods/insta360link-controller.git"
DEST="$HOME/.enith/insta360link-controller"

echo "✦ Configurando el puente del gimbal para Enith…"

if [[ "$(uname)" != "Darwin" ]]; then
  echo "  Este puente es solo para macOS. En Linux el Link ya gira sin puente."
  exit 1
fi

# 1) Homebrew
if ! command -v brew >/dev/null 2>&1; then
  echo "  ⚠️  Falta Homebrew. Instálalo desde https://brew.sh y vuelve a correr esto."
  exit 1
fi

# 2) Dependencias nativas
echo "  • Instalando dependencias (pkg-config, libwebsockets, cjson, openssl)…"
brew install pkg-config libwebsockets cjson openssl@3 >/dev/null

# 3) Código del daemon
if [[ -d "$DEST/.git" ]]; then
  echo "  • Actualizando el daemon…"
  git -C "$DEST" pull --ff-only >/dev/null 2>&1 || true
else
  echo "  • Descargando el daemon…"
  mkdir -p "$(dirname "$DEST")"
  git clone --depth 1 "$REPO" "$DEST" >/dev/null
fi

# 4) Compilar (busca el CMakeLists del daemon dondequiera que esté)
CMAKE_DIR="$(dirname "$(find "$DEST" -name CMakeLists.txt -path '*linkctl*' 2>/dev/null | head -1)")"
[[ -z "$CMAKE_DIR" || "$CMAKE_DIR" == "." ]] && CMAKE_DIR="$(dirname "$(find "$DEST" -name CMakeLists.txt 2>/dev/null | head -1)")"
if [[ -z "$CMAKE_DIR" || "$CMAKE_DIR" == "." ]]; then
  echo "  ⚠️  No encontré cómo compilar el daemon. Revisa $DEST y sus instrucciones."
  exit 1
fi

echo "  • Compilando en $CMAKE_DIR …"
rm -rf "$CMAKE_DIR/build"                 # build limpio (evita caché de intentos fallidos)
mkdir -p "$CMAKE_DIR/build"
BREW_PREFIX="$(brew --prefix)"
OPENSSL_PC="$(brew --prefix openssl@3 2>/dev/null)/lib/pkgconfig"
export PKG_CONFIG_PATH="${BREW_PREFIX}/lib/pkgconfig:${OPENSSL_PC}:$PKG_CONFIG_PATH"
( cd "$CMAKE_DIR/build" && cmake .. && make )

BIN="$(find "$CMAKE_DIR/build" -type f -name 'linkctl-daemon' -perm -111 2>/dev/null | head -1)"
[[ -z "$BIN" ]] && BIN="$(find "$CMAKE_DIR/build" -maxdepth 2 -type f -perm -111 2>/dev/null | head -1)"

echo ""
echo "  ✅ Listo."
echo "  ✦ Arranca el puente (déjalo abierto) con:"
echo "      $BIN"
echo "  ✦ Luego en Enith ⚙️ Ajustes → Medios activa \"Giro físico del gimbal\"."
echo "    La primera vez macOS puede pedir permiso de acceso a dispositivos USB; acéptalo."
echo ""
echo "  ¿Arrancar el puente ahora? (Ctrl+C para no)"
read -r _ && exec "$BIN"
