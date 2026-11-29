/**
 * Provisionamento automático de site UniFi (Fase 1).
 *
 * Quando o revendedor cadastra a empresa cliente com UniFi E informa a
 * credencial manostech-prov, o backend cria o site no controller, aponta
 * o portal externo para a ManosTech e tenta adotar o AP — sem o técnico
 * abrir o controller. Sem a credencial, o site fica `manual_pending` e o
 * guia traz os 3 passos manuais.
 *
 * ATENÇÃO — API interna, não versionada: os nomes de campo do
 * `guest_access` seguem a especificação da Fase 1 e PRECISAM ser validados
 * contra o controller do piloto (o `buildGuestAccessSetting` é o único
 * lugar que monta esse payload; ajuste ali se o piloto recusar um campo).
 * Se o controller devolver erro, o provisionamento falha com a mensagem
 * exata dele e o site fica `failed` — nada é marcado como pronto sem a
 * confirmação da API.
 */
import { UNIFI_PORTAL_BASE_URL, UNIFI_WALLED_GARDEN_DOMAINS } from "./unifi-guide";
import {
  UnifiControllerError,
  type UnifiClient,
  type UnifiControllerTarget,
  type UnifiCredentials,
} from "./unifi-controller.server";

/**
 * Configuração do portal de visitantes no site. Campos da especificação
 * da Fase 1: portal ativo, autenticação personalizada (externa), URL do
 * portal ManosTech, URL de retorno e a lista de domínios liberados antes
 * da autenticação (walled garden — a lista REAL do kit MikroTik).
 */
export function buildGuestAccessSetting(siteName: string): Record<string, unknown> {
  return {
    portal_enabled: true,
    auth: "custom",
    portal_url: UNIFI_PORTAL_BASE_URL,
    redirect_url: `${UNIFI_PORTAL_BASE_URL}/guest/s/${siteName}`,
    portal_pre_authorization: [...UNIFI_WALLED_GARDEN_DOMAINS],
  };
}

export type ProvisionUnifiSiteInput = {
  client: UnifiClient;
  target: UnifiControllerTarget;
  provCreds: UnifiCredentials;
  /** Descrição do site (nome da empresa); o controller gera o `name`. */
  siteDesc: string;
  /** MAC do AP a adotar (opcional). */
  apMac?: string | null | undefined;
};

export type ProvisionUnifiSiteResult = {
  /** Identificador real do site no controller (pode diferir do slug). */
  siteName: string;
  apAdopted: boolean;
  apReason: string;
};

export async function provisionUnifiSite(
  input: ProvisionUnifiSiteInput,
): Promise<ProvisionUnifiSiteResult> {
  const { client, target, provCreds, siteDesc } = input;

  try {
    await client.createSite(target, provCreds, siteDesc);
  } catch (error) {
    // O site pode já existir (cadastro repetido): resolve pela descrição
    // em vez de falhar. Qualquer outro erro aborta com a mensagem dele.
    const message = error instanceof Error ? error.message : String(error);
    if (!/exist/i.test(message)) throw error;
  }

  const sites = await client.listSites(target, provCreds, "prov");
  const site = sites.find((entry) => entry.desc === siteDesc) ?? sites[0] ?? null;
  if (!site) {
    throw new UnifiControllerError(
      "api_error",
      "O site foi criado mas não apareceu na lista de sites do controller. Tente de novo em instantes.",
    );
  }

  await client.rawApiCall(
    target,
    provCreds,
    "prov",
    "POST",
    `/s/${site.name}/set/setting/guest_access`,
    buildGuestAccessSetting(site.name),
  );

  let apAdopted = false;
  let apReason = "no_ap";
  if (input.apMac) {
    const adopted = await client.adoptPendingDevice(target, provCreds, site.name, input.apMac);
    apAdopted = adopted.adopted;
    apReason = adopted.reason;
  }

  return { siteName: site.name, apAdopted, apReason };
}
