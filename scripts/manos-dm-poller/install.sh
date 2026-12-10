#!/usr/bin/env bash
# ManosTech Caixa Extra — instalador do poller de DM (PR 2).
#
# UM comando único, pronto para colar no terminal da VPS (como root):
#
#   curl -fsSL https://raw.githubusercontent.com/Juvencio93/SystemManos/main/scripts/manos-dm-poller/install.sh | sudo bash
#
# RODAR APÓS O MERGE DA PR 2: os arquivos só existem na main depois
# do merge — antes disso o download falha com 404.
#
# O que o instalador faz:
#   1. baixa poller.py + manos-dm-poller.service para /opt/manos/dm-poller;
#   2. cria /etc/manos/dm-poller.env (0600) com SUPABASE_URL,
#      SUPABASE_SERVICE_ROLE_KEY (colados na hora, nunca no chat) e o
#      segredo RADIUS (extraído do clients.conf; se não achar, pede);
#   3. habilita e inicia o serviço systemd;
#   4. testa a resolução do IP do túnel da RB de bancada
#      (--resolve MT-BOTECOBARAO, ou outra identidade passada como
#      argumento: `... | sudo bash -s -- MT-IDENTIDADE`).
#
# O instalador NÃO toca no FreeRADIUS nem no WireGuard. Para
# desinstalar, ver o README.md ao lado.
set -euo pipefail

BASE_URL="${MANOS_DM_BASE_URL:-https://raw.githubusercontent.com/Juvencio93/SystemManos/main/scripts/manos-dm-poller}"
INSTALL_DIR="/opt/manos/dm-poller"
ENV_FILE="/etc/manos/dm-poller.env"
SECRET_FILE="/etc/manos/radius-secret"
SERVICE_FILE="/etc/systemd/system/manos-dm-poller.service"
IDENTITY="${1:-MT-BOTECOBARAO}"

die() { echo "ERRO: $*" >&2; exit 1; }

[ "$(id -u)" = "0" ] || die "rode como root (sudo bash)."
command -v python3 >/dev/null || die "python3 não encontrado."
command -v curl >/dev/null || die "curl não encontrado."
command -v systemctl >/dev/null || die "systemctl não encontrado (systemd)."

echo "== ManosTech — instalador do poller de DM =="
echo "-- Baixando arquivos de ${BASE_URL} ..."
mkdir -p "${INSTALL_DIR}" /etc/manos
curl -fsSL "${BASE_URL}/poller.py" -o "${INSTALL_DIR}/poller.py" || die "não baixei o poller.py (a PR 2 já foi mergeada na main?)"
curl -fsSL "${BASE_URL}/manos-dm-poller.service" -o "${SERVICE_FILE}" || die "não baixei o manos-dm-poller.service"
chmod 755 "${INSTALL_DIR}/poller.py"

# --- Segredo RADIUS: tenta extrair do clients.conf; se não achar, pede.
extract_radius_secret() {
  local conf=""
  for candidate in /etc/freeradius/3.0/clients.conf /etc/raddb/clients.conf /etc/freeradius/clients.conf; do
    [ -f "$candidate" ] && conf="$candidate" && break
  done
  [ -n "$conf" ] || return 1
  awk '
    /client[[:space:]]+mikrotik_manos/ { in_block = 1; next }
    in_block && /^[[:space:]]*}/ { exit }
    in_block && /secret[[:space:]]*=/ {
      sub(/^[^=]*=[[:space:]]*/, ""); sub(/[[:space:]]*$/, ""); gsub(/"/, "");
      print; exit
    }
  ' "$conf"
}

if [ ! -f "${ENV_FILE}" ]; then
  echo "-- Configurando ${ENV_FILE} (permissão 0600) ..."
  printf 'URL do Supabase (ex.: https://xyz.supabase.co): '
  read -r SUPABASE_URL
  [ -n "${SUPABASE_URL}" ] || die "URL vazia."
  case "${SUPABASE_URL}" in https://*) ;; *) die "a URL tem que começar com https://";; esac
  printf 'Chave service_role do Supabase (não aparece ao digitar): '
  read -rs SUPABASE_SERVICE_ROLE_KEY
  echo
  [ -n "${SUPABASE_SERVICE_ROLE_KEY}" ] || die "chave vazia."

  RADIUS_SECRET="$(extract_radius_secret || true)"
  if [ -n "${RADIUS_SECRET}" ]; then
    echo "-- Segredo RADIUS lido do clients.conf (não mostro o valor)."
  else
    printf 'Segredo RADIUS (o mesmo do clients.conf / da entrada /radius — não aparece ao digitar): '
    read -rs RADIUS_SECRET
    echo
    [ -n "${RADIUS_SECRET}" ] || die "segredo vazio."
  fi

  umask 077
  cat > "${ENV_FILE}" <<EOF
SUPABASE_URL=${SUPABASE_URL}
SUPABASE_SERVICE_ROLE_KEY=${SUPABASE_SERVICE_ROLE_KEY}
EOF
  printf '%s' "${RADIUS_SECRET}" > "${SECRET_FILE}"
  chmod 600 "${ENV_FILE}" "${SECRET_FILE}"
  echo "RADIUS_SECRET_FILE=${SECRET_FILE}" >> "${ENV_FILE}"
  unset SUPABASE_SERVICE_ROLE_KEY RADIUS_SECRET
else
  echo "-- ${ENV_FILE} já existe — mantido (apague para reconfigurar)."
fi

echo "-- Habilitando e iniciando o serviço ..."
systemctl daemon-reload
systemctl enable --now manos-dm-poller.service

echo "-- Testando a resolução do túnel (${IDENTITY}) ..."
if python3 "${INSTALL_DIR}/poller.py" --resolve "${IDENTITY}"; then
  echo "-- OK: o poller resolve o IP do túnel desta RB."
else
  echo "AVISO: não resolvi o túnel de ${IDENTITY}. O DM vai falhar com"
  echo "  'tunnel_unknown' até o mapeamento existir — veja o README.md"
  echo "  (seção 'O poller não acha o IP do túnel') e complete o"
  echo "  /etc/manos/dm-map.json, ou confira o enrollments.db."
fi

echo
echo "== Pronto. Comandos úteis =="
echo "  systemctl status manos-dm-poller.service"
echo "  journalctl -u manos-dm-poller.service -f"
echo "  python3 ${INSTALL_DIR}/poller.py --once   (uma passada manual)"
