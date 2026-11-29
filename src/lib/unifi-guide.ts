/**
 * Guia do técnico UniFi + constantes do adapter (puro, sem servidor).
 *
 * Este módulo é importado pelo modal "Nova Empresa Cliente" (client-side)
 * para baixar o GUIA-UNIFI-<EMPRESA>.txt, e pelo provisionamento
 * server-side para os mesmos valores — por isso não importa nada de
 * servidor (nem `node:*`, nem `.server.ts`).
 */

import { normalizeMac } from "./rb-inventory";

/** Base do portal: onde o visitante cai ao se conectar no Wi-Fi UniFi. */
export const UNIFI_PORTAL_BASE_URL = "https://manostech-system.com.br";

/**
 * Walled garden (acesso pré-autorização) — a lista REAL usada hoje pelo
 * kit MikroTik (gerador do .rsc e login.html v4): o domínio do portal, o
 * subdomínio dele e o host do Supabase (Storage + API, mesmo host).
 *
 * O Turnstile NÃO está na lista porque o formulário do portal não usa
 * verificação anti-robô (só o login e o auto-cadastro de revendedor usam);
 * se o portal passar a usar, inclua `challenges.cloudflare.com` aqui e no
 * guest_access do controller.
 */
export const UNIFI_WALLED_GARDEN_DOMAINS = [
  "manostech-system.com.br",
  "*.manostech-system.com.br",
  "idzvginmbesnkcaapehh.supabase.co",
] as const;

/** Nome do site no controller, derivado do slug da empresa. */
export function buildUnifiSiteName(companySlug: string): string {
  const clean = companySlug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return clean || "loja";
}

/** URL de inform do controller (adoção Layer 3): http://<host>:8080/inform. */
export function unifiInformUrl(controllerBaseUrl: string): string {
  try {
    const url = new URL(controllerBaseUrl);
    return `http://${url.hostname}:8080/inform`;
  } catch {
    return "http://<controller>:8080/inform";
  }
}

/** Host do controller, para as instruções do guia. */
export function unifiControllerHost(controllerBaseUrl: string): string {
  try {
    return new URL(controllerBaseUrl).hostname;
  } catch {
    return controllerBaseUrl;
  }
}

export type UnifiGuideInput = {
  companyName: string;
  siteName: string;
  portalUrl: string;
  controllerBaseUrl: string;
  apMac: string;
  /** Estado do provisionamento automático quando o guia foi gerado. */
  provisioningStatus: "provisioned" | "manual_pending" | "failed" | "pending";
  provisioningError?: string | null;
  /** Quando o AP já está adotado em outro site/controller. */
  apAlreadyAdopted?: boolean;
};

/**
 * Guia do técnico em campo — as 4 pré-condições explícitas da adoção
 * Layer 3 + o comando set-inform (2x, exigência do firmware UniFi).
 * Quando o provisionamento automático não aconteceu, inclui os 3 campos
 * manuais (criar o site, apontar o portal externo e a lista de domínios).
 */
export function buildUnifiGuide(input: UnifiGuideInput): string {
  const informUrl = unifiInformUrl(input.controllerBaseUrl);
  const host = unifiControllerHost(input.controllerBaseUrl);
  const apMac = normalizeMac(input.apMac) ?? input.apMac;
  const lines = [
    `Guia UniFi — ${input.companyName}`,
    `Portal: ${input.portalUrl}`,
    `Site no controller: ${input.siteName}`,
    `Controller: ${input.controllerBaseUrl}`,
    `AP: ${apMac}`,
    ``,
    `SITUAÇÃO DO PROVISIONAMENTO`,
    input.provisioningStatus === "provisioned"
      ? `O site já foi criado no controller e o portal externo já está apontado para a ManosTech. Falta só adotar o AP abaixo.`
      : input.provisioningStatus === "failed"
        ? `O provisionamento automático FALHOU (${input.provisioningError ?? "erro na API do controller"}). Siga os 3 passos manuais abaixo e depois adote o AP.`
        : `O site ainda NÃO foi criado no controller (sem credencial de provisionamento salva). Siga os 3 passos manuais abaixo e depois adote o AP.`,
    ``,
    `PRÉ-CONDIÇÕES PARA ADOTAR O AP (conferir antes de começar)`,
    `1. AP em padrão de fábrica (usuário ubnt / senha ubnt). Se o AP já esteve em outro controller, resete antes: via SSH (syswrapper.sh restore-default) ou pelo botão físico de reset.`,
    `2. Saída liberada na rede local até ${host}: TCP 8080 (inform) e UDP 3478 (STUN, para o status online e os comandos em tempo real não atrasarem).`,
    `3. O AP precisa resolver o nome ${host} no DNS da rede.`,
    `4. Depois do set-inform, o AP aparece como "Pending Adoption" no controller — é só aprovar (o painel da ManosTech tenta adotar sozinho; se não adotar, clique em "Adopt" no aplicativo UniFi).`,
    ``,
    `ADOÇÃO DO AP (1 comando, rodar 2 vezes)`,
    `Conecte um notebook ou celular na mesma rede do AP e rode via SSH (ssh ubnt@<ip-do-ap>):`,
    `  set-inform ${informUrl}`,
    `  set-inform ${informUrl}`,
    `O firmware do UniFi exige o comando 2 vezes para gravar o endereço do controller.`,
    ``,
    `Se o provedor controla a ONU do cliente, dá para pré-configurar a adoção pela Option 43 do DHCP ou pelo DNS da ONU — aí o AP já nasce apontado para o controller, sem SSH.`,
    ``,
  ];
  if (input.apAlreadyAdopted) {
    lines.push(
      `ATENÇÃO — AP JÁ ADOTADO EM OUTRO LUGAR`,
      `Este AP já está adotado em outro site ou controller. Antes do set-inform, esqueça o AP no site antigo ("Forget" no controller) ou resete o AP para o padrão de fábrica (pré-condição 1).`,
      ``,
    );
  }
  if (input.provisioningStatus !== "provisioned") {
    lines.push(
      `PASSOS MANUAIS NO CONTROLLER (só quando o provisionamento automático não aconteceu)`,
      `1. Criar o site: no controller, crie um site com o nome "${input.siteName}" (descrição: ${input.companyName}).`,
      `2. Apontar o portal externo: em Configurações do site → Guest Control (ou Hotspot), ative o portal, escolha autenticação personalizada (Custom) e aponte o portal externo para:`,
      `   ${input.portalUrl}`,
      `3. Liberar o acesso pré-autorização (walled garden) com estes domínios:`,
      ...UNIFI_WALLED_GARDEN_DOMAINS.map((domain) => `   - ${domain}`),
      ``,
    );
  }
  lines.push(
    `DEPOIS DE ADOTAR`,
    `O AP aparece no painel da ManosTech como online. O visitante que se conectar cai no portal ${input.portalUrl} e, depois do cadastro, o Wi-Fi libera sozinho.`,
    ``,
    `Dúvidas? Fale com a ManosTech pelo painel do seu revendedor.`,
  );
  return lines.join("\n");
}
