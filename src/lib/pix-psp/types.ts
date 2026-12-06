/**
 * Caixa Extra v1 — tipos do adaptador PSP (server-side only).
 *
 * Um adaptador por PSP atrás de uma interface única: o resto do sistema
 * (portal pago, polling, baixa idempotente, Caixa Extra) trabalha só com
 * estes tipos e nunca sabe qual PSP está ativo (ARQUITETURA.md §7.1).
 *
 * Regra do projeto: mensagens de erro SEMPRE leigas, em pt-BR, sem vazar
 * detalhe técnico de API. Erros de PSP viram mensagem leiga no adapter
 * antes de subir para a rota ou para o painel.
 */

export type PixPspProvider = "asaas" | "mercadopago" | "efi" | "lynxpix";

export type PixPaymentStatus = "pending" | "paid" | "expired" | "refunded";

export interface PixChargeInput {
  /** Valor em centavos (ex.: 1990 = R$ 19,90). */
  amountCents: number;
  /** txid do PIX dinâmico, gerado pelo ManosTech (único global). */
  txid: string;
  /** Quando o QR expira (regra do Caixa Extra: criação + 10 min). */
  expiresAt: Date;
  description?: string;
  /**
   * Documento (CPF/CNPJ) da EMPRESA dona da filial — nunca do visitante.
   * Só o Asaas exige um cliente para criar a cobrança; o cliente criado é
   * a empresa, com este documento (ARQUITETURA.md §7.2).
   */
  companyDocument?: string;
  /** Nome fantasia/razão social da empresa — só o Asaas usa. */
  companyName?: string;
}

export interface PixCharge {
  /** Id da cobrança no PSP (Asaas: payment.id; MP: String(payment.id)). */
  pspPaymentId: string;
  txid: string;
  /** Código copia-e-cola do PIX. */
  payload: string;
  /** QR em base64 (Asaas: encodedImage; MP: qr_code_base64 como data URI) ou null. */
  qrCodeImage: string | null;
  expiresAt: Date;
}

export interface PixPaymentCheck {
  status: PixPaymentStatus;
  amountCents: number | null;
  txid: string | null;
  /**
   * Hora do pagamento no PSP (ISO), quando a API a devolve. O motor
   * grava como `paid_at` na baixa (Fase 3, item 16 — B11): sem ela, a
   * venda cai no dia da baixa, não no dia do pagamento. Adapters que
   * não devolvem a hora deixam null e o motor usa a hora da baixa.
   */
  paidAt?: string | null;
  /**
   * Chave PIX de destino da cobrança, quando a API do PSP a devolve.
   * O motor confere contra a chave da filial antes de dar baixa
   * (trava 2); adapters que não devolvem a chave deixam null e o
   * motor pula a conferência — a prova continua sendo a consulta
   * na conta do estabelecimento daquela filial. Hoje nenhum adapter
   * devolve a chave (a LynxPix não tem endpoint para isso).
   */
  pixKey?: string | null;
}

export interface NormalizedPixEvent {
  pspPaymentId: string;
  txid: string | null;
  amountCents: number | null;
  status: PixPaymentStatus;
  rawEventType: string;
}

export interface PixPspAdapter {
  provider: PixPspProvider;
  /**
   * Validação ativa ao salvar (ARQUITETURA.md §8.5): autentica de verdade
   * no PSP com o token informado. Nunca lança: devolve { ok: false, error }
   * com mensagem leiga. Quando o PSP distingue teste/produção, o sucesso
   * devolve também o `mode` ("test" | "live") — a LynxPix aceita chave
   * de testes; os demais só aceitam produção.
   */
  validateCredentials(input: {
    accessToken: string;
    pixKey?: string | null;
  }): Promise<{ ok: true; mode?: "test" | "live" } | { ok: false; error: string }>;
  /** Cria a cobrança PIX dinâmica. Erros lançados são mensagens leigas. */
  createPixCharge(input: PixChargeInput & { accessToken: string }): Promise<PixCharge>;
  /** Consulta o estado de uma cobrança (fallback do polling). Erros lançados são mensagens leigas. */
  getPaymentStatus(input: { accessToken: string; pspPaymentId: string }): Promise<PixPaymentStatus>;
  /**
   * Confirmação na API oficial do PSP (trava 2, ARQUITETURA.md §8.2):
   * devolve status + valor exato + txid da cobrança, para o motor comparar
   * com o passe ANTES de dar baixa. A baixa nunca usa só o status:
   * valor divergente ou txid diferente bloqueiam a liberação.
   * O destino (chave PIX) é provado pelo próprio token: a consulta é feita
   * na conta do estabelecimento daquela filial, então um pagamento de
   * outra conta não aparece aqui. Erros lançados são mensagens leigas.
   */
  verifyPayment(input: { accessToken: string; pspPaymentId: string }): Promise<PixPaymentCheck>;
  /**
   * Cadastra o webhook do ManosTech no PSP. Quando o PSP não permite o
   * cadastro via API, devolve { webhookId: null, manualUrl } para a UI
   * exibir a URL pronta para colar — o polling cobre a ausência do webhook.
   * `appId` é só do Mercado Pago (o cadastro via API exige o app).
   */
  ensureWebhook(input: {
    accessToken: string;
    webhookUrl: string;
    webhookToken: string;
    existingWebhookId?: string | null;
    appId?: string | null;
  }): Promise<{ webhookId: string | null; manualUrl?: string }>;
  /**
   * Normaliza o evento de webhook para o formato interno. Sem o id do
   * pagamento no corpo, retorna null (evento ignorado).
   * O webhook é SÓ gatilho: nenhuma baixa acontece a partir daqui sem
   * confirmar status, valor e txid na API oficial do PSP (trava 2).
   */
  normalizeWebhookEvent(rawBody: unknown, headers: Headers): NormalizedPixEvent | null;
}

/** Mensagens leigas compartilhadas pelos adapters (pt-BR, sem detalhe técnico). */
export const PIX_PSP_LEIGO_ERRORS = {
  invalidToken: "Não consegui validar a chave. Confira se é a chave de produção e tente de novo.",
  validationUnavailable: "Não consegui validar agora — tente de novo em instantes.",
  chargeFailed: "Não consegui gerar o PIX agora — tente de novo.",
  invalidTokenForCharge:
    "Não consegui gerar o PIX — a chave do estabelecimento parece inválida. Confira a configuração de recebimento e tente de novo.",
  statusFailed: "Não consegui consultar o pagamento agora — tente de novo.",
  webhookFailed: "Não consegui cadastrar o aviso automático de pagamento. Tente de novo.",
  missingCompanyDocument:
    "Faltou o documento da empresa para gerar o PIX. Atualize o cadastro da empresa e tente de novo.",
} as const;

function pixSiteBaseUrl(): string {
  const explicit = process.env["VITE_SITE_URL"]?.trim();
  return explicit
    ? explicit.replace(/\/+$/, "")
    : process.env["VERCEL_URL"]?.trim()
      ? `https://${process.env["VERCEL_URL"].trim()}`.replace(/\/+$/, "")
      : "https://manostech-system.com.br";
}

/**
 * URL real da rota de webhook do Caixa Extra, com a filial:
 * https://<site>/api/public/pix-pass-webhook/<provider>/<branchId>.
 * A rota é a única que existe (`pix-pass-webhook.$provider.$branchId`) —
 * a filial faz parte do caminho porque a rota não a descobre sozinha.
 * Mesmo padrão de resolveSiteUrl (VITE_SITE_URL, senão VERCEL_URL);
 * sem nenhuma das duas, cai no domínio de produção.
 *
 * Vale para todos os PSPs (Asaas, Mercado Pago, EFI, LynxPix): é a URL
 * que o PSP chama quando o pagamento é confirmado. O webhook continua
 * sendo só gatilho — a baixa só acontece após confirmar status, valor
 * e txid na API oficial do PSP (trava 2).
 */
export function pixPassWebhookUrl(
  provider: PixPspProvider | "lynxpix",
  branchId: string,
): string {
  return `${pixSiteBaseUrl()}/api/public/pix-pass-webhook/${provider}/${branchId}`;
}

export function isPixPspProvider(value: unknown): value is PixPspProvider {
  return value === "asaas" || value === "mercadopago" || value === "efi" || value === "lynxpix";
}
