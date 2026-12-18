#!/usr/bin/env bash
[ -n "${BASH_VERSION:-}" ] || exec bash "$0" "$@"
set -u

action=${1:-}
if [[ -z $action ]]; then
    # File managers can launch executable scripts without a terminal.
    if [[ ! -t 0 && ! -p /dev/stdin && ! -f /dev/stdin && ( -n ${DISPLAY:-} || -n ${WAYLAND_DISPLAY:-} ) ]]; then
        for terminal in xdg-terminal-exec konsole gnome-terminal x-terminal-emulator xterm; do
            command -v "$terminal" >/dev/null || continue
            case $terminal in
                xdg-terminal-exec) exec "$terminal" bash "$0" ;;
                gnome-terminal) exec "$terminal" -- bash "$0" ;;
                *) exec "$terminal" -e bash "$0" ;;
            esac
        done
    fi
    printf '%s\n\n' 'OpenCodex auf Port 10100. Der Wechsel unterbricht laufende Anfragen.' \
        'Stable und Dev nutzen dieselbe Konfiguration.'
    printf '%s\n' '1. Dev aktivieren' '2. Stable wiederherstellen' '3. Status anzeigen'
    read -r -n 1 -p 'Auswahl [1-3]: ' selection || exit 1
    printf '\n'
    case $selection in
        1) action=dev ;;
        2) action=stable ;;
        3) action=status ;;
        *) exit 1 ;;
    esac
fi

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P) || exit 1
runtime_dir=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
export XDG_RUNTIME_DIR=$runtime_dir

run_switch() {
    local bun
    for bun in "$script_dir/../node_modules/bun/bin/bun" "${BUN_INSTALL:-$HOME/.bun}/bin/bun" \
        "$HOME/.local/bin/bun" "$(command -v bun || true)"; do
        if [[ -x $bun ]] && "$bun" -e 'if (process.platform !== "linux") process.exit(1)' >/dev/null 2>&1; then
            if [[ $action == status ]]; then
                "$bun" "$script_dir/switch-opencodex-linux.ts" status
            elif [[ -d $runtime_dir ]]; then
                flock -n -E 75 "$runtime_dir/opencodex-proxy-switch.lock" \
                    "$bun" "$script_dir/switch-opencodex-linux.ts" "$action"
                local result=$?
                if [[ $result == 75 ]]; then
                    printf '%s\n' 'Ein Proxy-Wechsel läuft bereits.' >&2
                fi
                return "$result"
            else
                printf '%s\n' 'Keine systemd-Benutzersitzung gefunden.' >&2
                return 1
            fi
            return $?
        fi
    done
    printf '%s\n' 'Linux-Bun fehlt. Installiere Bun und führe im Checkout bun install aus.' >&2
    return 1
}

run_switch
result=$?
if [[ $# == 0 && -t 0 ]]; then
    read -r -p 'Enter zum Schließen …' _ || true
fi
exit "$result"
