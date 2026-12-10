# Manos Tech - atualizacao Caixa Extra PR 1: liberacao silenciosa (kit 2026.12.10.1).
# Para RBs JA INSTALADAS: suba este arquivo e importe. Ele aplica na RB de
# bancada (e nas de producao, quando chegar a hora) o que a bancada do T2
# provou em 10/12/2026 — sem tocar em hotspot, usuarios, paginas, pools,
# DHCP, NAT, bridges, RADIUS principal ou Heartbeat.
#
# O QUE ELE FAZ (so isso):
#   - perfil hsprof1: login-by=mac,http-chap,http-pap +
#     mac-auth-mode=mac-as-username-and-password. O login por MAC e REDE DE
#     SEGURANCA para primeira conexao e reconexao limpa — NAO e o motor da
#     volta apos o pagamento (o motor e o portal: o handoff mt_... re-autentica
#     depois do DM; na bancada a volta veio pelo portal, nao pelo MAC).
#   - /ip dns static NXDOMAIN para mask.icloud.com e mask-h2.icloud.com:
#     com o Private Relay bloqueado no DNS local, o iPhone desliga o relay
#     nesta rede e abre o portal (T7 provado 09/12).
#   - /radius incoming accept=yes port=3799: a RB passa a receber o DM
#     (Disconnect-Message) da VPS.
#   - regra de firewall MANOS-DM-ALLOW no topo da chain input: aceita UDP
#     3799 vindo da VPS pelo tunel (10.77.0.1). Regra estreita: so da VPS,
#     so 3799.
#   - idempotente: rodar 2x nao duplica nada. Imprime o resumo no log.
#
# O QUE ELE NAO FAZ (nunca):
#   - NAO cria a entrada /radius do tunel (10.77.0.1): ela precisa do
#     segredo RADIUS, e segredo NUNCA vai em arquivo estatico. Passo
#     manual, uma vez, no WinBox: IP -> RADIUS -> + : Address 10.77.0.1,
#     Secret = o segredo lido no clients.conf da VPS (o mesmo da entrada
#     principal), Service hotspot, Comment MANOS-RADIUS-TUNEL, OK. Sem
#     essa entrada a RB descarta o DM em silencio ("No reply from server").
#   - NAO muda login-timeout (continua none): login-timeout curto inundaria
#     o FreeRADIUS com celulares ociosos — fora da v1 por decisao do debate.
#   - NAO instala CoA: fora da v1 (o DM derruba a cortesia de forma
#     cirurgica pelo usuario mt_...).
#   - NAO usa radius-mac-authentication: esse parametro NAO EXISTE no
#     perfil do hotspot do RouterOS 7.23.1 (refutado 09/12).
#   - NAO reseta, recria ou apaga hotspot, perfil, usuarios, paginas,
#     pools, DHCP, NAT, firewall existente, bridges ou Heartbeat.
#
# COMO APLICAR: WinBox -> Files -> arraste este arquivo -> Terminal:
#   /import MANOS-CAIXA-EXTRA-PR1-UPDATE.rsc
# COMO CONFERIR:
#   /ip hotspot profile print detail where name="hsprof1"
#     (login-by tem que mostrar mac,http-chap,http-pap)
#   /ip dns static print where name~"mask.icloud.com"
#     (2 entradas, type NXDOMAIN)
#   /radius incoming print
#     (accept=yes port=3799)
#   /ip firewall filter print where comment="MANOS-DM-ALLOW"
#     (1 regra, no topo da chain input)
#   /log print where message~"MANOS-PR1"
# Use em Safe Mode. RouterOS v7.
:put "MANOS-CAIXA-EXTRA-PR1|BEGIN|1"

:if ([:len [/ip hotspot find]] = 0) do={
  :log error "MANOS-PR1: hotspot nao encontrado - o kit base nao esta instalado nesta RB. Nada foi alterado."
  :error "MANOS-PR1: hotspot nao encontrado"
}
:if ([:len [/ip hotspot profile find where name="hsprof1"]] = 0) do={
  :log error "MANOS-PR1: perfil hsprof1 nao encontrado. Nada foi alterado."
  :error "MANOS-PR1: perfil hsprof1 nao encontrado"
}

# 1) Login por MAC (rede de seguranca) + portal. Sem mac-cookie: o manual
# confirma que DM e Session-Timeout apagam o cookie — ele nao serve como
# memoria de transicao cortesia -> pago.
:if ([:len [/ip hotspot profile find where name="hsprof1" and login-by="mac,http-chap,http-pap"]] = 0) do={
  /ip hotspot profile set [find where name="hsprof1"] login-by=mac,http-chap,http-pap mac-auth-mode=mac-as-username-and-password
  :log info "MANOS-PR1: login-by=mac,http-chap,http-pap + mac-auth-mode ligado no hsprof1"
} else={
  /ip hotspot profile set [find where name="hsprof1"] mac-auth-mode=mac-as-username-and-password
  :log info "MANOS-PR1: login-by=mac ja estava ligado no hsprof1"
}

# 2) Private Relay: NXDOMAIN nos dois dominios do iCloud.
:local relayAdded 0
:local relayKept 0
:foreach relayHost in={"mask.icloud.com";"mask-h2.icloud.com"} do={
  :if ([:len [/ip dns static find where name=$relayHost]] = 0) do={
    /ip dns static add name=$relayHost type=NXDOMAIN comment="MANOS-PRIVATE-RELAY"
    :set relayAdded ($relayAdded + 1)
    :log info ("MANOS-PR1: NXDOMAIN adicionado: " . $relayHost)
  } else={
    :set relayKept ($relayKept + 1)
    :log info ("MANOS-PR1: NXDOMAIN ja existia: " . $relayHost)
  }
}

# 3) Receber o DM da VPS (UDP 3799).
/radius incoming set accept=yes port=3799
:log info "MANOS-PR1: /radius incoming accept=yes port=3799"

# 4) Aceitar o DM da VPS no topo da chain input (um drop anterior engoliria
# o pacote antes do accept). So da VPS (10.77.0.1), so UDP 3799.
:if ([:len [/ip firewall filter find where comment="MANOS-DM-ALLOW"]] = 0) do={
  /ip firewall filter add chain=input action=accept protocol=udp src-address=10.77.0.1 dst-port=3799 comment="MANOS-DM-ALLOW" place-before=0
  :log info "MANOS-PR1: regra MANOS-DM-ALLOW criada no topo da chain input"
} else={
  /ip firewall filter set [find where comment="MANOS-DM-ALLOW"] chain=input action=accept protocol=udp src-address=10.77.0.1 dst-port=3799 disabled=no
  :local firstRule [:pick [/ip firewall filter find] 0]
  :local dmRule [:pick [/ip firewall filter find where comment="MANOS-DM-ALLOW"] 0]
  :if ($dmRule != $firstRule) do={ /ip firewall filter move $dmRule destination=$firstRule }
  :log info "MANOS-PR1: regra MANOS-DM-ALLOW ja existia (garantida no topo)"
}

:local loginBy [/ip hotspot profile get [find where name="hsprof1"] login-by]
:local incomingAccept [/radius incoming get accept]
:log info ("MANOS-PR1: kit PR1 aplicado - login-by=" . $loginBy . ", NXDOMAIN adicionados: " . $relayAdded . ", ja existiam: " . $relayKept . ", incoming accept=" . $incomingAccept . ". Falta manual: entrada /radius 10.77.0.1 (ver cabecalho).")
:put ("MANOS-CAIXA-EXTRA-PR1|END|1|login-by=" . $loginBy . "|relayAdded=" . $relayAdded . "|relayKept=" . $relayKept . "|incomingAccept=" . $incomingAccept)
