# Manos Tech - atualizacao do walled garden para o PIX (Caixa Extra v1).
# Para RBs JA INSTALADAS: suba este arquivo e importe. Ele so ADICIONA as
# APIs dos PSPs ao walled garden do hotspot, para que um visitante ainda sem
# login alcance os dominios dos PSPs.
#
# O QUE ELE FAZ (so isso):
#   - adiciona 6 entradas em /ip hotspot walled-garden ip (comment MANOS-PIX):
#       api.asaas.com, api-sandbox.asaas.com (Asaas prod + sandbox),
#       api.mercadopago.com (Mercado Pago),
#       pix.api.efipay.com.br, pix-h.api.efipay.com.br (EFI prod + sandbox),
#       lynxpix.cc (LynxPix).
#   - se a entrada ja existe, so garante action=accept e disabled=no.
#   - idempotente: rodar 2x nao duplica nada. Imprime o resumo no log.
#
# O QUE ELE NAO FAZ (nunca):
#   - nao reseta, recria ou apaga hotspot, perfil, usuarios, paginas, pools,
#     DHCP, NAT, firewall, bridges, RADIUS ou Heartbeat;
#   - nao muda Client Isolation (Default Forward = Off): isso e manual, na
#     interface wireless/AP, conforme o guia de ativacao do Caixa Extra;
#   - nao instala o fluxo pago em si: portal pago, RADIUS e PSP vivem no
#     servidor (PRs 2 e 3). Sem PSP validado e plano ativo no painel, o
#     portal continua no gratuito (fail-open) mesmo com este arquivo aplicado.
#
# DOMINIOS VERIFICADOS (2026-12-05):
#   - Asaas: api.asaas.com (producao) e api-sandbox.asaas.com (sandbox),
#     conferidos no adapter src/lib/pix-psp/asaas.adapter.ts.
#   - Mercado Pago: api.mercadopago.com, conferido no adapter
#     src/lib/pix-psp/mercadopago.adapter.ts.
#   - EFI: pix.api.efipay.com.br (producao) e pix-h.api.efipay.com.br
#     (sandbox), conferidos na documentacao oficial da EFI
#     (dev.efipay.com.br). ATENCAO: a arquitetura citava "api.efi.com.br",
#     que NAO e o dominio da API Pix da EFI - nao use esse dominio.
#   - LynxPix: lynxpix.cc, conferido no adapter
#     src/lib/pix-psp/lynxpix.adapter.ts (base https://lynxpix.cc/api/v1).
#
# COMO APLICAR: WinBox -> Files -> arraste este arquivo -> Terminal:
#   /import MANOS-PIX-WALLED-GARDEN-UPDATE.rsc
# COMO CONFERIR: /ip hotspot walled-garden ip print where comment="MANOS-PIX"
#   (tem que listar as 6 entradas) e /log print where message~"MANOS-PIX".
# Use em Safe Mode. RouterOS v7.
:put "MANOS-PIX-WALLED-GARDEN|BEGIN|1"

:if ([:len [/ip hotspot find]] = 0) do={
  :log error "MANOS-PIX: hotspot nao encontrado - o kit base nao esta instalado nesta RB. Nada foi alterado."
  :error "MANOS-PIX: hotspot nao encontrado"
}

:local pixAdded 0
:local pixKept 0
:foreach pixHost in={"api.asaas.com";"api-sandbox.asaas.com";"api.mercadopago.com";"pix.api.efipay.com.br";"pix-h.api.efipay.com.br";"lynxpix.cc"} do={
  :if ([:len [/ip hotspot walled-garden ip find where dst-host=$pixHost]] = 0) do={
    /ip hotspot walled-garden ip add dst-host=$pixHost action=accept comment="MANOS-PIX"
    :set pixAdded ($pixAdded + 1)
    :log info ("MANOS-PIX: walled garden adicionado: " . $pixHost)
  } else={
    /ip hotspot walled-garden ip set [find where dst-host=$pixHost] action=accept disabled=no
    :set pixKept ($pixKept + 1)
    :log info ("MANOS-PIX: walled garden ja existia: " . $pixHost)
  }
}

:local pixTotal [:len [/ip hotspot walled-garden ip find where comment="MANOS-PIX"]]
:log info ("MANOS-PIX: walled garden do PIX atualizado - adicionados: " . $pixAdded . ", ja existiam: " . $pixKept . ", total MANOS-PIX: " . $pixTotal)
:put ("MANOS-PIX-WALLED-GARDEN|END|1|added=" . $pixAdded . "|kept=" . $pixKept . "|total=" . $pixTotal)
