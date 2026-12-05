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

export type PixPspProvider = "asaas" | "mercadopago" | "efi";

export type PixPaymentStatus = "pending" | "paid" | "expired" | "refunded";

/**
 * Credenciais EFI Bank (ARQUITETURA.md §7.4): OAuth2 + mTLS.
 * O token OAuth2 dura 1 h e é obtido a cada operação pelo adapter — por
 * isso o motor nunca guarda token EFI: o que fica cifrado no banco é o
 * `client_id`/`client_secret` + o certificado. `certificate` é o .p12 em
 * base64 ou o PEM (certificado + chave no mesmo texto). A senha do
 * certificado é opcional: o .p12 gerado na conta Efí normalmente não tem
 * senha (vazia). `sandbox` escolhe a base de homologação
 * (`pix-h.api.efipay.com.br`) em vez da produção
 * (`pix.api.efipay.com.br`).
 */
export interface EfiCredentials {
  clientId: string;
  clientSecret: string;
  certificate: string;
  certificatePassword?: string | null;
  sandbox: boolean;
}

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
  /**
   * Chave PIX de destino da cobrança — só a EFI usa: o `PUT /v2/cob`
   * exige a `chave` que vai receber o pagamento.
   */
  pixKey?: string;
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
   * no PSP com o token informado e confirma que é token de produção.
   * Nunca lança: devolve { ok: false, error } com mensagem leiga.
   * `efiCredentials` é só da EFI (certificado + OAuth2); os outros
   * adaptadores ignoram.
   */
  validateCredentials(input: {
    accessToken: string;
    pixKey?: string | null;
    efiCredentials?: EfiCredentials;
  }): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Cria a cobrança PIX dinâmica. Erros lançados são mensagens leigas. */
  createPixCharge(
    input: PixChargeInput & { accessToken: string; efiCredentials?: EfiCredentials },
  ): Promise<PixCharge>;
  /** Consulta o estado de uma cobrança (fallback do polling). Erros lançados são mensagens leigas. */
  getPaymentStatus(input: {
    accessToken: string;
    pspPaymentId: string;
    efiCredentials?: EfiCredentials;
  }): Promise<PixPaymentStatus>;
  /**
   * Confirmação na API oficial do PSP (trava 2, ARQUITETURA.md §8.2):
   * devolve status + valor exato + txid da cobrança, para o motor comparar
   * com o passe ANTES de dar baixa. A baixa nunca usa só o status:
   * valor divergente ou txid diferente bloqueiam a liberação.
   * O destino (chave PIX) é provado pelo próprio token: a consulta é feita
   * na conta do estabelecimento daquela filial, então um pagamento de
   * outra conta não aparece aqui. Erros lançados são mensagens leigas.
   */
  verifyPayment(input: {
    accessToken: string;
    pspPaymentId: string;
    efiCredentials?: EfiCredentials;
  }): Promise<PixPaymentCheck>;
  /**
   * Cadastra o webhook do ManosTech no PSP. Quando o PSP não permite o
   * cadastro via API, devolve { webhookId: null, manualUrl } para a UI
   * exibir a URL pronta para colar — o polling cobre a ausência do webhook.
   * `appId` é só do Mercado Pago (o cadastro via API exige o app).
   * `pixKey` é só da EFI (`PUT /v2/webhook/{chave}`).
   */
  ensureWebhook(input: {
    accessToken: string;
    webhookUrl: string;
    webhookToken: string;
    existingWebhookId?: string | null;
    appId?: string | null;
    efiCredentials?: EfiCredentials;
    pixKey?: string | null;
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
  efiMissingCredentials:
    "Faltam os dados da EFI. Informe o client_id, o client_secret e o certificado.",
  efiInvalidCredentials:
    "Não consegui validar na EFI. Confira o client_id e o client_secret da aplicação e tente de novo.",
  efiCertificateExpired:
    "O certificado EFI está vencido. Gere um novo certificado na conta Efí e suba aqui.",
  efiCertificatePassword:
    "A senha do certificado EFI está incorreta. Confira a senha e tente de novo.",
  efiCertificateUnreadable:
    "Não consegui ler o certificado EFI. Confira se o arquivo é o .p12 (ou .pem) gerado na conta Efí.",
  efiCertificateNoKey:
    "O certificado EFI veio sem a chave privada. Suba o arquivo completo gerado na conta Efí.",
  efiScopeSend:
    "A aplicação Efí está com o 'Envio de PIX' ativado. Por segurança, o ManosTech não aceita essa permissão: desmarque 'Envio de PIX' na aplicação Efí e tente de novo.",
  efiPixKeyNotFound:
    "Não encontrei essa chave Pix na conta Efí. Confira a chave Pix e tente de novo.",
  efiMissingPixKey: "Informe a chave Pix do estabelecimento para gerar o QR na EFI.",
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
 *
 * A EFI ainda recebe `?hmac=<token>&ignorar=` na URL: o `hmac` é o token
 * do webhook da filial (a rota valida) e o `ignorar=` impede a EFI de
 * acrescentar `/pix` ao final da URL (documentação oficial da Efí).
 */
export function pixPassWebhookUrl(
  provider: PixPspProvider | "lynxpix",
  branchId: string,
): string {
  return `${pixSiteBaseUrl()}/api/public/pix-pass-webhook/${provider}/${branchId}`;
}

export function isPixPspProvider(value: unknown): value is PixPspProvider {
  return value === "asaas" || value === "mercadopago" || value === "efi";
}
