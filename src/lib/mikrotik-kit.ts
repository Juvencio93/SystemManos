/**
 * Caixa Extra v1 — gerador do kit MikroTik (PR 1: liberação silenciosa).
 *
 * Módulo PURO (sem imports de servidor além de node:crypto): constrói o
 * script de ativação personalizado que a rota
 * `/api/internal/mikrotik-activation` entrega para a RB. Testado em
 * `mikrotik-kit.test.ts` — o texto do kit é contrato com a RB de bancada,
 * então cada item da PR 1 tem um assert.
 *
 * ATENÇÃO — nunca importar este módulo de rota cliente: ele usa
 * node:crypto (o segredo RADIUS só existe no servidor). O plugin de
 * import-protection do TanStack Start quebra o build se um arquivo
 * importado por rota cliente puxar código server-only, mesmo que
 * indiretamente (ver `src/lib/billing-unit.ts`).
 *
 * Desenho (debate 10/12, bancada T2 provada):
 * - `login-by=mac,http-chap,http-pap` + `mac-auth-mode` é REDE DE
 *   SEGURANÇA para primeira conexão/reconexão limpa — NÃO é o motor da
 *   volta. O motor é o portal (o handoff `mt_...` re-autentica após o
 *   DM); a volta pelo Access-Request MAC não aconteceu na bancada
 *   (10/12 10:26: a volta veio pelo portal, com o host retido na tabela).
 * - SEM login-timeout curto na v1 (inundaria o FreeRADIUS com celulares
 *   ociosos — rejeitado no debate). SEM CoA na v1.
 * - `radius-mac-authentication` NÃO EXISTE no perfil do hotspot do
 *   RouterOS 7.23.1 — nunca emitir esse parâmetro (refutado 09/12).
 */

import { createHash } from "node:crypto";

/** Versão do kit (vai no header X-Manos-Kit-Version do heartbeat). */
export const MIKROTIK_KIT_VERSION = "2026.12.10.1";

/** Login por MAC como rede de segurança + portal (PR 1). */
export const PR1_LOGIN_BY = "mac,http-chap,http-pap";
export const PR1_MAC_AUTH_MODE = "mac-as-username-and-password";

/** IP da VPS dentro do túnel WireGuard (origem do DM). */
export const PR1_TUNNEL_RADIUS_ADDRESS = "10.77.0.1";

/** Comentário da entrada `/radius` do túnel (DM via UDP 3799). */
export const PR1_TUNNEL_RADIUS_COMMENT = "MANOS-RADIUS-TUNEL";

/** Domínios do iCloud Private Relay — NXDOMAIN para o iPhone abrir o CNA. */
export const PR1_PRIVATE_RELAY_HOSTS = ["mask.icloud.com", "mask-h2.icloud.com"] as const;

/** Comentário da regra de firewall que aceita o DM (UDP 3799 da VPS). */
export const PR1_DM_FIREWALL_COMMENT = "MANOS-DM-ALLOW";

export function radiusMarker(secret: string) {
  return `MANOS-RADIUS-${createHash("sha256").update(secret).digest("hex").slice(0, 16)}-V5`;
}

/**
 * Script de ativação personalizado da RB (base + RADIUS + heartbeat são
 * concatenados pela rota; este é só o meio). Idempotente: pode ser
 * importado de novo sem duplicar nada.
 *
 * Ordem das entradas `/radius`: a do host público (autenticação) vem
 * primeiro e a do túnel depois — a RB já tinha as duas na bancada e a
 * autenticação seguiu funcionando (logs 10/12 10:22). A busca da entrada
 * principal é por `service + address`: com duas entradas `service=hotspot`
 * no ar, um `find where service=hotspot` sozinho podia acertar a do
 * túnel e trocar o endereço/segredo dela pelo do host público.
 */
export function buildActivationScript(identity: string, radiusHost: string, radiusSecret: string) {
  return `# Personalized activation for ${identity}; requires MANOS-HOTSPOT-BASE.rsc first.
# Caixa Extra PR 1 (liberacao silenciosa): login por MAC + DM (UDP 3799) +
# bloqueio do Private Relay (NXDOMAIN). Sem login-timeout curto, sem CoA.
:local routerIdentity "${identity}"
:local radiusHost "${radiusHost}"
:local radiusSecret "${radiusSecret}"
:if ([:len [/ip hotspot find where name="hotspot1"]] = 0) do={ :error "MANOS base not installed: hotspot1 is missing" }
:if ([:len [/ip hotspot profile find where name="hsprof1"]] = 0) do={ :error "MANOS base not installed: hsprof1 is missing" }
/system identity set name=$routerIdentity
:if ([:len [/radius find where service=hotspot address=$radiusHost]] = 0) do={
  /radius add service=hotspot address=$radiusHost secret=$radiusSecret authentication-port=1812 accounting-port=1813 timeout=3s require-message-auth=no disabled=no comment="${radiusMarker(radiusSecret)}"
} else={
  /radius set [find where service=hotspot address=$radiusHost] address=$radiusHost secret=$radiusSecret authentication-port=1812 accounting-port=1813 timeout=3s require-message-auth=no disabled=no comment="${radiusMarker(radiusSecret)}"
}
# Entrada do tunel (DM via UDP 3799): o pedido sai da VPS com origem
# 10.77.0.1 e a RB so aceita quando a origem bate com uma entrada /radius.
# Mesmo segredo da entrada principal (o cliente FreeRADIUS e global).
:if ([:len [/radius find where address="${PR1_TUNNEL_RADIUS_ADDRESS}"]] = 0) do={
  /radius add service=hotspot address=${PR1_TUNNEL_RADIUS_ADDRESS} secret=$radiusSecret authentication-port=1812 accounting-port=1813 timeout=3s require-message-auth=no disabled=no comment="${PR1_TUNNEL_RADIUS_COMMENT}"
} else={
  /radius set [find where address="${PR1_TUNNEL_RADIUS_ADDRESS}"] service=hotspot secret=$radiusSecret authentication-port=1812 accounting-port=1813 timeout=3s require-message-auth=no disabled=no comment="${PR1_TUNNEL_RADIUS_COMMENT}"
}
# O /radius incoming recebe o DM (Disconnect-Message) da VPS.
/radius incoming set accept=yes port=3799
# Login por MAC (rede de seguranca p/ primeira conexao e reconexao limpa) +
# portal. O motor da volta apos o pagamento e o portal, nao o MAC.
/ip hotspot profile set [find where name="hsprof1"] use-radius=yes radius-accounting=yes login-by=${PR1_LOGIN_BY} mac-auth-mode=${PR1_MAC_AUTH_MODE} html-directory="/flash/hotspot" html-directory-override=""
/ip hotspot set [find where name="hotspot1"] idle-timeout=none keepalive-timeout=none login-timeout=none disabled=no
# iPhone com Private Relay ligado nao abre o portal: o DNS local responde
# NXDOMAIN e o iOS desliga o relay nesta rede (T7 provado 09/12).
:foreach relayHost in={${PR1_PRIVATE_RELAY_HOSTS.map((host) => `"${host}"`).join(";")}} do={
  :if ([:len [/ip dns static find where name=$relayHost]] = 0) do={ /ip dns static add name=$relayHost type=NXDOMAIN comment="MANOS-PRIVATE-RELAY" }
}
# DM da VPS (UDP 3799) aceito no topo da chain input — um drop anterior
# engoliria o pacote antes do accept. Regra estreita: so da VPS, so 3799.
:if ([:len [/ip firewall filter find where comment="${PR1_DM_FIREWALL_COMMENT}"]] = 0) do={
  /ip firewall filter add chain=input action=accept protocol=udp src-address=${PR1_TUNNEL_RADIUS_ADDRESS} dst-port=3799 comment="${PR1_DM_FIREWALL_COMMENT}" place-before=0
} else={
  /ip firewall filter set [find where comment="${PR1_DM_FIREWALL_COMMENT}"] chain=input action=accept protocol=udp src-address=${PR1_TUNNEL_RADIUS_ADDRESS} dst-port=3799 disabled=no
  :local firstRule [:pick [/ip firewall filter find] 0]
  :local dmRule [:pick [/ip firewall filter find where comment="${PR1_DM_FIREWALL_COMMENT}"] 0]
  :if ($dmRule != $firstRule) do={ /ip firewall filter move $dmRule destination=$firstRule }
}
:foreach host in={"manostech-system.com.br";"*.manostech-system.com.br";"idzvginmbesnkcaapehh.supabase.co"} do={
  :if ([:len [/ip hotspot walled-garden ip find where dst-host=$host]] = 0) do={ /ip hotspot walled-garden ip add dst-host=$host action=accept comment="MANOS-PORTAL" }
}
:log info "Manos Tech activation complete for $routerIdentity"
`;
}
