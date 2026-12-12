#!/bin/sh
set -eu
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

[ "$#" -eq 1 ] && [ -n "$1" ] || fail 'Укажи каталог для установки Tuna.'
[ "$(uname -s)" = Darwin ] || fail 'Этот установщик предназначен для macOS.'
case "$(uname -m)" in
  arm64) arch=arm64 ;;
  x86_64) arch=amd64 ;;
  *) fail 'Для этого процессора нет сборки Tuna.' ;;
esac

case "$1" in
  /*) dir=$1 ;;
  *) dir=$PWD/$1 ;;
esac
mkdir -p "$dir"
if [ -e "$dir/tuna" ] || [ -L "$dir/tuna" ]; then
  fail 'В каталоге уже есть файл tuna. Установка отменена.'
fi

tmp=$(mktemp -d "$dir/.tuna.XXXXXXXX")
cleanup() {
  rm -f "$tmp/tuna.tar.gz" "$tmp/tuna"
  rmdir "$tmp"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

url="https://releases.tuna.am/tuna/latest/tuna_darwin_${arch}.tar.gz"
curl -qfsSL --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time 120 \
  --output "$tmp/tuna.tar.gz" "$url" || fail 'Не удалось скачать Tuna.'
tar -xzOf "$tmp/tuna.tar.gz" tuna > "$tmp/tuna" || fail 'Не удалось извлечь Tuna из архива.'
chmod 700 "$tmp/tuna"

# Developer ID Application and signing team published by https://tuna.am/docs/guides/install/install-cli/
requirement='=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "FW65BD237L"'
codesign --verify --strict -R "$requirement" "$tmp/tuna" || fail 'Не удалось подтвердить подпись разработчика Tuna. Установка отменена.'

# A hard link publishes the verified binary atomically without replacing a concurrent install.
ln "$tmp/tuna" "$dir/" || fail 'Не удалось установить Tuna. Проверь, свободно ли имя файла.'
