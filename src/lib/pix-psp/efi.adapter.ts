/**
 * Caixa Extra v1 — adaptador EFI Bank / Efí (server-side only).
 *
 * API Pix da Efí (documentação oficial em dev.efipay.com.br):
 * - Produção: https://pix.api.efipay.com.br
 * - Homologação (sandbox): https://pix-h.api.efipay.com.br
 * - Autenticação: OAuth2 `client_credentials` (`POST /oauth/token`,
 *   Basic `client_id:client_secret`) + mTLS com o certificado .p12/.pem
 *   do cliente EM TODAS as requisições, inclusive no token. O token dura
 *   1 h e é obtido a cada operação pelo adapter — o motor nunca guarda
 *   token EFI (o que fica cifrado no banco é client_id/secret + cert).
 * - Cobrança: `PUT /v2/cob/{txid}` (o txid do ManosTech é a chave da
 *   cobrança; a resposta traz `loc.id`) → `GET /v2/loc/{id}/qrcode`
 *   (copia-e-cola + imagem). O `psp_payment_id` do passe é o próprio txid.
 * - Consulta: `GET /v2/cob/{txid}` (`ATIVA`/`CONCLUIDA`/`REMOVIDA_*`).
 * - Webhook: `PUT /v2/webhook/{chave}` com `{ webhookUrl }` e o header
 *   `x-skip-mtls-checking: true` (o servidor é a Vercel e não consegue
 *   exigir o certificado de cliente da Efí; a validação do callback é
 *   pelo `hmac` na URL + a confirmação na API, trava 2). A URL leva
 *   `?hmac=<token>&ignorar=`: o `ignorar=` impede a Efí de acrescentar
 *   `/pix` ao final da URL (documentação oficial).
 * - Estorno: a notificação `pix` traz `endToEndId` + `devolucoes`; cada
 *   devolução é conferida em `GET /v2/pix/{e2e}/devolucao/{id}` e o passe
 *   só vira `refunded` com devolução total (`DEVOLVIDO`).
 *
 * mTLS no Node: o `fetch` global não aceita certificado de cliente — o
 * transporte padrão usa `node:https` com `https.Agent({ pfx, passphrase })`
 * (ou `{ cert, key }` para PEM). O transporte é injetável no construtor
 * para os testes (mock de HTTP).
 *
 * Escopos (validados no `scope` da resposta do token): obrigatórios
 * `cob.write`, `cob.read`, `payloadlocation.read` (o QR só existe nesse
 * endpoint), `webhook.write`, `webhook.read` e `pix.read` (a consulta da
 * devolução). PROIBIDOS: `pix.send` e `pix.write` (movimentam dinheiro —
 * enviar Pix e pedir devolução). A arquitetura §7.4 listava só os 4 de
 * cobrança/webhook; `payloadlocation.read` e `pix.read` entram porque a
 * própria documentação da Efí os exige para o QR e para a devolução.
 *
 * O certificado é lido com `node-forge` (.p12) ou `X509Certificate`
 * (PEM): senha errada, arquivo inválido, falta da chave privada e
 * expiração viram erro leigo específico ANTES de qualquer chamada HTTP.
 * Erros de rede/TLS viram erro leigo genérico — nunca detalhe técnico.
 */

import { X509Certificate } from "node:crypto";
import { request as httpsRequest, Agent as HttpsAgent, type AgentOptions } from "node:https";
import * as forge from "node-forge";

import type {
  EfiCredentials,
  NormalizedPixEvent,
  PixCharge,
  PixChargeInput,
  PixPaymentCheck,
  PixPaymentStatus,
  PixPspAdapter,
} from "./types";
import { PIX_PSP_LEIGO_ERRORS } from "./types";

export const EFI_API_BASE_PRODUCTION = "https://pix.api.efipay.com.br";
export const EFI_API_BASE_SANDBOX = "https://pix-h.api.efipay.com.br";
const EFI_USER_AGENT = "ManosTech/1.0 (Efi Pix API; server)";

/**
 * Escopos mínimos para o fluxo do Caixa Extra (ver o comentário do
 * cabeçalho: os dois últimos não estavam na lista da arquitetura, mas a
 * documentação da Efí os exige para o QR e para a devolução).
 */
export const EFI_REQUIRED_SCOPES = [
  "cob.write",
  "cob.read",
  "payloadlocation.read",
  "webhook.write",
  "webhook.read",
  "pix.read",
] as const;

/** Escopos de movimentação de dinheiro — nunca aceitos (trava 6). */
export const EFI_FORBIDDEN_SCOPES = ["pix.send", "pix.write"] as const;

const EFI_SCOPE_LEIGO_LABELS: Record<string, string> = {
  "cob.write": "criar cobranças",
  "cob.read": "consultar cobranças",
  "payloadlocation.read": "gerar o QR Code",
  "webhook.write": "cadastrar o aviso automático de pagamento",
  "webhook.read": "consultar o aviso automático de pagamento",
  "pix.read": "consultar Pix e devoluções",
};

class EfiApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "EfiApiError";
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Transporte HTTP com mTLS (injetável para testes)
// ---------------------------------------------------------------------------

export type EfiHttpRequest = {
  url: string;
  method: "GET" | "POST" | "PUT" | "DELETE";
  headers?: Record<string, string>;
  body?: string | undefined;
  /** Opções mTLS do certificado do cliente (.p12 ou PEM). */
  agentOptions: AgentOptions;
};

export type EfiHttpResponse = { status: number; body: string };

export type EfiHttpTransport = (request: EfiHttpRequest) => Promise<EfiHttpResponse>;

function buildEfiAgentOptions(credentials: EfiCredentials): AgentOptions {
  const certificate = credentials.certificate.trim();
  if (certificate.startsWith("-----BEGIN")) {
    // PEM com certificado + chave no mesmo texto (conversão do .p12 via
    // `openssl pkcs12 -out certificado.pem -nodes`): o mesmo texto serve
    // de `cert` e de `key`.
    return {
      cert: certificate,
      key: certificate,
      passphrase: credentials.certificatePassword ?? undefined,
    };
  }
  // .p12 em base64. O .p12 gerado na conta Efí normalmente não tem senha:
  // senha vazia vale como "sem senha" para o OpenSSL.
  return {
    pfx: Buffer.from(certificate, "base64"),
    passphrase: credentials.certificatePassword ?? "",
  };
}

async function httpsEfiTransport(request: EfiHttpRequest): Promise<EfiHttpResponse> {
  const url = new URL(request.url);
  const agent = new HttpsAgent(request.agentOptions);
  return new Promise<EfiHttpResponse>((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: request.method,
        headers: request.headers,
        agent,
        signal: AbortSignal.timeout(30_000),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (request.body) req.write(request.body);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Certificado (.p12 via node-forge, PEM via X509Certificate)
// ---------------------------------------------------------------------------

export type EfiCertificateInfo = {
  format: "p12" | "pem";
  /** Validade do certificado (`notAfter`). */
  expiresAt: Date;
};

/**
 * OIDs dos bags PKCS#12. O `forge.pki.oids` é um mapa de índice nos tipos
 * do node-forge, por isso os valores vivem aqui como strings.
 */
const EFI_OIDS = {
  certBag: "1.2.840.113549.1.12.10.1.3",
  pkcs8ShroudedKeyBag: "1.2.840.113549.1.12.10.1.2",
  keyBag: "1.2.840.113549.1.12.10.1.1",
} as const;

/**
 * Lê o certificado e devolve a validade. Lança erro leigo quando a senha
 * está errada, o arquivo não é um certificado válido, falta a chave
 * privada ou o certificado está vencido. Não faz HTTP.
 */
export function parseEfiCertificate(
  certificate: string,
  password?: string | null,
): EfiCertificateInfo {
  const value = (certificate ?? "").trim();
  if (!value) {
    throw new Error(PIX_PSP_LEIGO_ERRORS.efiCertificateUnreadable);
  }

  if (value.startsWith("-----BEGIN")) {
    if (!/-----BEGIN (?:RSA )?PRIVATE KEY-----/.test(value)) {
      throw new Error(PIX_PSP_LEIGO_ERRORS.efiCertificateNoKey);
    }
    let x509: X509Certificate;
    try {
      x509 = new X509Certificate(value);
    } catch {
      throw new Error(PIX_PSP_LEIGO_ERRORS.efiCertificateUnreadable);
    }
    const expiresAt = new Date(x509.validTo);
    if (Number.isNaN(expiresAt.getTime())) {
      throw new Error(PIX_PSP_LEIGO_ERRORS.efiCertificateUnreadable);
    }
    if (expiresAt.getTime() <= Date.now()) {
      throw new Error(PIX_PSP_LEIGO_ERRORS.efiCertificateExpired);
    }
    return { format: "pem", expiresAt };
  }

  let asn1: forge.asn1.Asn1;
  try {
    asn1 = forge.asn1.fromDer(forge.util.decode64(value));
  } catch {
    throw new Error(PIX_PSP_LEIGO_ERRORS.efiCertificateUnreadable);
  }
  let p12: forge.pkcs12.Pkcs12Pfx;
  try {
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, password ?? "");
  } catch {
    // O ASN.1 é válido mas o PKCS#12 não abriu: senha errada.
    throw new Error(PIX_PSP_LEIGO_ERRORS.efiCertificatePassword);
  }
  const certBag = p12.getBags({ bagType: EFI_OIDS.certBag })[EFI_OIDS.certBag]?.[0];
  const cert = certBag?.cert;
  if (!cert) {
    throw new Error(PIX_PSP_LEIGO_ERRORS.efiCertificateUnreadable);
  }
  const keyBags = p12.getBags({ bagType: EFI_OIDS.pkcs8ShroudedKeyBag })[
    EFI_OIDS.pkcs8ShroudedKeyBag
  ];
  const plainKeyBags = p12.getBags({ bagType: EFI_OIDS.keyBag })[EFI_OIDS.keyBag];
  if ((keyBags?.length ?? 0) === 0 && (plainKeyBags?.length ?? 0) === 0) {
    throw new Error(PIX_PSP_LEIGO_ERRORS.efiCertificateNoKey);
  }
  const expiresAt = cert.validity.notAfter;
  if (expiresAt.getTime() <= Date.now()) {
    throw new Error(PIX_PSP_LEIGO_ERRORS.efiCertificateExpired);
  }
  return { format: "p12", expiresAt };
}

// ---------------------------------------------------------------------------
// Utilitários
// ---------------------------------------------------------------------------

function efiApiBase(credentials: EfiCredentials): string {
  return credentials.sandbox ? EFI_API_BASE_SANDBOX : EFI_API_BASE_PRODUCTION;
}

function safeJson(body: string): any {
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    return {};
  }
}

function parseEfiMoney(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const amount = Number(value);
  if (!Number.isFinite(amount)) return null;
  return Math.round(amount * 100);
}

function isRandomPixKey(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function mapEfiCobStatus(status: unknown): PixPaymentStatus {
  switch (status) {
    case "CONCLUIDA":
      return "paid";
    case "REMOVIDA_PELO_USUARIO_RECEBEDOR":
    case "REMOVIDA_PELO_PSP":
      return "expired";
    default:
      return "pending";
  }
}

/** Erro de transporte/TLS vira erro leigo; expiração tem mensagem própria. */
function mapEfiTransportError(error: unknown): Error {
  const message = error instanceof Error ? error.message : "";
  if (/expired/i.test(message)) {
    return new Error(PIX_PSP_LEIGO_ERRORS.efiCertificateExpired);
  }
  return new Error(PIX_PSP_LEIGO_ERRORS.validationUnavailable);
}

function assertEfiScopes(scopes: string[]): void {
  const granted = new Set(scopes);
  const forbidden = EFI_FORBIDDEN_SCOPES.filter((scope) => granted.has(scope));
  if (forbidden.length > 0) {
    throw new Error(PIX_PSP_LEIGO_ERRORS.efiScopeSend);
  }
  const missing = EFI_REQUIRED_SCOPES.filter((scope) => !granted.has(scope));
  if (missing.length > 0) {
    const labels = missing.map((scope) => EFI_SCOPE_LEIGO_LABELS[scope] ?? scope);
    throw new Error(
      `Falta liberar na aplicação Efí: ${labels.join(", ")}. Ajuste os escopos na conta Efí e tente de novo.`,
    );
  }
}

export class EfiPixPspAdapter implements PixPspAdapter {
  readonly provider = "efi" as const;
  private readonly transport: EfiHttpTransport;

  constructor(options?: { transport?: EfiHttpTransport }) {
    this.transport = options?.transport ?? httpsEfiTransport;
  }

  private requireCredentials(input: { efiCredentials?: EfiCredentials }): EfiCredentials {
    const credentials = input.efiCredentials;
    if (!credentials?.clientId || !credentials?.clientSecret || !credentials?.certificate) {
      throw new Error(PIX_PSP_LEIGO_ERRORS.efiMissingCredentials);
    }
    return credentials;
  }

  private async callEfi(input: {
    credentials: EfiCredentials;
    endpoint: string;
    method?: "GET" | "POST" | "PUT" | "DELETE";
    accessToken?: string;
    basicAuth?: string;
    body?: Record<string, unknown>;
    headers?: Record<string, string>;
  }): Promise<any> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": EFI_USER_AGENT,
      ...(input.accessToken ? { Authorization: `Bearer ${input.accessToken}` } : {}),
      ...(input.basicAuth ? { Authorization: `Basic ${input.basicAuth}` } : {}),
      ...(input.headers ?? {}),
    };
    let response: EfiHttpResponse;
    try {
      response = await this.transport({
        url: `${efiApiBase(input.credentials)}${input.endpoint}`,
        method: input.method ?? "GET",
        headers,
        body: input.body === undefined ? undefined : JSON.stringify(input.body),
        agentOptions: buildEfiAgentOptions(input.credentials),
      });
    } catch (error) {
      throw mapEfiTransportError(error);
    }

    const payload = safeJson(response.body);
    if (response.status < 200 || response.status >= 300) {
      // Mensagem crua da API fica só no erro interno (log do servidor).
      // Quem chama converte para mensagem leiga antes de responder.
      const message =
        payload?.mensagem ||
        payload?.detail ||
        payload?.title ||
        `EFI retornou erro ${response.status}.`;
      throw new EfiApiError(response.status, String(message));
    }
    return payload;
  }

  /** OAuth2 com mTLS: devolve o token e os escopos concedidos. */
  private async getToken(credentials: EfiCredentials): Promise<{
    accessToken: string;
    scopes: string[];
  }> {
    const basic = Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString(
      "base64",
    );
    let payload: any;
    try {
      payload = await this.callEfi({
        credentials,
        endpoint: "/oauth/token",
        method: "POST",
        basicAuth: basic,
        body: { grant_type: "client_credentials" },
      });
    } catch (error) {
      if (error instanceof EfiApiError && (error.status === 401 || error.status === 403)) {
        throw new Error(PIX_PSP_LEIGO_ERRORS.efiInvalidCredentials);
      }
      throw error;
    }
    const accessToken = typeof payload?.access_token === "string" ? payload.access_token : "";
    if (!accessToken) {
      throw new Error(PIX_PSP_LEIGO_ERRORS.validationUnavailable);
    }
    const scopes =
      typeof payload?.scope === "string" ? payload.scope.split(/\s+/).filter(Boolean) : [];
    return { accessToken, scopes };
  }

  /**
   * Validação ativa ao salvar: certificado legível e dentro da validade,
   * token OAuth2 com mTLS, escopos mínimos sem `pix.send`/`pix.write` e
   * chave PIX (aleatória) presente na conta. Nunca lança.
   */
  async validateCredentials(input: {
    accessToken: string;
    pixKey?: string | null;
    efiCredentials?: EfiCredentials;
  }): Promise<{ ok: true } | { ok: false; error: string }> {
    let credentials: EfiCredentials;
    try {
      credentials = this.requireCredentials(input);
      parseEfiCertificate(credentials.certificate, credentials.certificatePassword);
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : PIX_PSP_LEIGO_ERRORS.validationUnavailable,
      };
    }

    try {
      const { accessToken, scopes } = await this.getToken(credentials);
      try {
        assertEfiScopes(scopes);
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof Error ? error.message : PIX_PSP_LEIGO_ERRORS.validationUnavailable,
        };
      }

      // Lista as chaves PIX aleatórias da conta (best-effort): quando a
      // chave configurada é aleatória, ela precisa estar na conta Efí.
      // Chave de outro tipo (CPF/e-mail/telefone) não aparece nessa lista
      // — a EFI só lista aleatórias em /v2/gn/evp — e o pagamento da
      // cobrança falharia depois com erro leigo de qualquer forma.
      const pixKey = input.pixKey?.trim();
      if (pixKey && isRandomPixKey(pixKey)) {
        try {
          const evp = await this.callEfi({
            credentials,
            endpoint: "/v2/gn/evp",
            accessToken,
          });
          const keys = Array.isArray(evp?.chaves) ? (evp.chaves as unknown[]) : [];
          if (!keys.includes(pixKey)) {
            return { ok: false, error: PIX_PSP_LEIGO_ERRORS.efiPixKeyNotFound };
          }
        } catch (error) {
          // Sem o escopo `gn.pix.evp.read` a lista volta 403: não é
          // escopo obrigatório do fluxo, então não trava a validação.
          if (error instanceof EfiApiError && error.status === 403) {
            return { ok: true };
          }
          throw error;
        }
      }
      return { ok: true };
    } catch (error) {
      // Erro leigo já pronto (ex.: credenciais inválidas do token, certificado
      // vencido detectado no TLS) volta como está, sem rebaixar para genérico.
      if (
        error instanceof Error &&
        (Object.values(PIX_PSP_LEIGO_ERRORS) as string[]).includes(error.message)
      ) {
        return { ok: false, error: error.message };
      }
      if (error instanceof EfiApiError && (error.status === 401 || error.status === 403)) {
        return { ok: false, error: PIX_PSP_LEIGO_ERRORS.efiInvalidCredentials };
      }
      return { ok: false, error: PIX_PSP_LEIGO_ERRORS.validationUnavailable };
    }
  }

  async createPixCharge(
    input: PixChargeInput & { accessToken: string; efiCredentials?: EfiCredentials },
  ): Promise<PixCharge> {
    try {
      const credentials = this.requireCredentials(input);
      if (!input.pixKey?.trim()) {
        throw new Error(PIX_PSP_LEIGO_ERRORS.efiMissingPixKey);
      }
      parseEfiCertificate(credentials.certificate, credentials.certificatePassword);

      const { accessToken } = await this.getToken(credentials);
      const expiracao = Math.min(
        2592000,
        Math.max(60, Math.ceil((input.expiresAt.getTime() - Date.now()) / 1000)),
      );
      const cob = await this.callEfi({
        credentials,
        endpoint: `/v2/cob/${encodeURIComponent(input.txid)}`,
        method: "PUT",
        accessToken,
        body: {
          calendario: { expiracao },
          valor: { original: (input.amountCents / 100).toFixed(2) },
          chave: input.pixKey.trim(),
          ...(input.description ? { solicitacaoPagador: input.description.slice(0, 140) } : {}),
        },
      });
      const locId = cob?.loc?.id;
      if (locId === undefined || locId === null) {
        throw new Error(PIX_PSP_LEIGO_ERRORS.chargeFailed);
      }

      const qr = await this.callEfi({
        credentials,
        endpoint: `/v2/loc/${encodeURIComponent(String(locId))}/qrcode`,
        accessToken,
      });
      const payload = typeof qr?.qrcode === "string" ? qr.qrcode : null;
      if (!payload) {
        throw new Error(PIX_PSP_LEIGO_ERRORS.chargeFailed);
      }
      return {
        pspPaymentId: input.txid,
        txid: input.txid,
        payload,
        qrCodeImage: typeof qr?.imagemQrcode === "string" ? qr.imagemQrcode : null,
        expiresAt: input.expiresAt,
      };
    } catch (error) {
      if (
        error instanceof Error &&
        (Object.values(PIX_PSP_LEIGO_ERRORS) as string[]).includes(error.message)
      ) {
        throw error;
      }
      if (error instanceof EfiApiError && (error.status === 401 || error.status === 403)) {
        throw new Error(PIX_PSP_LEIGO_ERRORS.invalidTokenForCharge);
      }
      throw new Error(PIX_PSP_LEIGO_ERRORS.chargeFailed);
    }
  }

  async getPaymentStatus(input: {
    accessToken: string;
    pspPaymentId: string;
    efiCredentials?: EfiCredentials;
  }): Promise<PixPaymentStatus> {
    const check = await this.verifyPayment(input);
    return check.status;
  }

  async verifyPayment(input: {
    accessToken: string;
    pspPaymentId: string;
    efiCredentials?: EfiCredentials;
  }): Promise<PixPaymentCheck> {
    try {
      const credentials = this.requireCredentials(input);
      parseEfiCertificate(credentials.certificate, credentials.certificatePassword);

      const { accessToken } = await this.getToken(credentials);
      const cob = await this.callEfi({
        credentials,
        endpoint: `/v2/cob/${encodeURIComponent(input.pspPaymentId)}`,
        accessToken,
      });
      const status = mapEfiCobStatus(cob?.status);
      const amountCents = parseEfiMoney(cob?.valor?.original);
      const txid = typeof cob?.txid === "string" ? cob.txid : null;

      if (status === "paid") {
        const refunded = await this.isFullyRefunded(credentials, accessToken, cob);
        if (refunded) {
          return { status: "refunded", amountCents, txid };
        }
      }
      return { status, amountCents, txid };
    } catch (error) {
      if (
        error instanceof Error &&
        (Object.values(PIX_PSP_LEIGO_ERRORS) as string[]).includes(error.message)
      ) {
        throw error;
      }
      if (error instanceof EfiApiError && (error.status === 401 || error.status === 403)) {
        throw new Error(PIX_PSP_LEIGO_ERRORS.invalidTokenForCharge);
      }
      throw new Error(PIX_PSP_LEIGO_ERRORS.statusFailed);
    }
  }

  /**
   * Devolução total? A cobrança paga traz `pix[].devolucoes`; cada
   * devolução é conferida na API (`GET /v2/pix/{e2e}/devolucao/{id}`) e
   * só `DEVOLVIDO` soma. Sem a consulta (falha de rede), vale o status
   * que veio na própria cobrança.
   */
  private async isFullyRefunded(
    credentials: EfiCredentials,
    accessToken: string,
    cob: any,
  ): Promise<boolean> {
    const totalCents = parseEfiMoney(cob?.valor?.original);
    if (totalCents === null || totalCents <= 0) return false;
    const pixList = Array.isArray(cob?.pix) ? cob.pix : [];
    let refundedCents = 0;
    for (const pix of pixList) {
      const devolucoes = Array.isArray(pix?.devolucoes) ? pix.devolucoes : [];
      for (const devolucao of devolucoes) {
        const id = typeof devolucao?.id === "string" ? devolucao.id : null;
        const endToEndId = typeof pix?.endToEndId === "string" ? pix.endToEndId : null;
        if (!id || !endToEndId) continue;
        try {
          const detail = await this.callEfi({
            credentials,
            endpoint: `/v2/pix/${encodeURIComponent(endToEndId)}/devolucao/${encodeURIComponent(id)}`,
            accessToken,
          });
          if (detail?.status === "DEVOLVIDO") {
            refundedCents += parseEfiMoney(detail?.valor) ?? 0;
          }
        } catch {
          if (devolucao?.status === "DEVOLVIDO") {
            refundedCents += parseEfiMoney(devolucao?.valor) ?? 0;
          }
        }
      }
    }
    return refundedCents >= totalCents && refundedCents > 0;
  }

  async ensureWebhook(input: {
    accessToken: string;
    webhookUrl: string;
    webhookToken: string;
    existingWebhookId?: string | null;
    efiCredentials?: EfiCredentials;
    pixKey?: string | null;
  }): Promise<{ webhookId: string | null; manualUrl?: string }> {
    // Mesmo padrão do Mercado Pago: sem cadastro via API, a UI exibe a
    // URL pronta para colar e o polling cobre a venda.
    const manual = { webhookId: null, manualUrl: input.webhookUrl };
    const credentials = input.efiCredentials;
    const pixKey = input.pixKey?.trim();
    if (
      !credentials?.clientId ||
      !credentials?.clientSecret ||
      !credentials?.certificate ||
      !pixKey
    ) {
      return manual;
    }
    try {
      parseEfiCertificate(credentials.certificate, credentials.certificatePassword);
      const { accessToken } = await this.getToken(credentials);
      await this.callEfi({
        credentials,
        endpoint: `/v2/webhook/${encodeURIComponent(pixKey)}`,
        method: "PUT",
        accessToken,
        body: { webhookUrl: input.webhookUrl },
        // A Vercel não consegue exigir o certificado de cliente da Efí no
        // endpoint: o cadastro pula a checagem mTLS do servidor. A
        // validação do callback é pelo `hmac` na URL + a confirmação na
        // API (trava 2) — nunca só pelo corpo do webhook.
        headers: { "x-skip-mtls-checking": "true" },
      });
      // Uma chave Pix só pode ter uma URL: a chave identifica o webhook.
      return { webhookId: pixKey };
    } catch {
      return manual;
    }
  }

  normalizeWebhookEvent(rawBody: unknown, _headers: Headers): NormalizedPixEvent | null {
    // A validação do `hmac` da URL acontece na rota (comparado com o
    // token do webhook cifrado da filial), como no Asaas — este método só
    // normaliza o corpo. A confirmação é sempre pela API (trava 2).
    if (!rawBody || typeof rawBody !== "object") return null;
    const pixList = (rawBody as { pix?: unknown }).pix;
    if (!Array.isArray(pixList) || pixList.length === 0) return null;
    const first = pixList[0] as {
      endToEndId?: unknown;
      txid?: unknown;
      valor?: unknown;
      devolucoes?: unknown;
    };
    const txid = typeof first?.txid === "string" ? first.txid : null;
    if (!txid) return null;
    const amountCents = typeof first?.valor === "string" ? parseEfiMoney(first.valor) : null;
    const devolucoes = Array.isArray(first?.devolucoes) ? first.devolucoes : [];
    const refundedCents = devolucoes
      .filter((item) => (item as { status?: unknown })?.status === "DEVOLVIDO")
      .reduce((sum, item) => sum + (parseEfiMoney((item as { valor?: unknown })?.valor) ?? 0), 0);
    // O pspPaymentId da EFI é o txid (a cobrança é identificada por ele).
    return {
      pspPaymentId: txid,
      txid,
      amountCents,
      status:
        amountCents !== null && refundedCents > 0 && refundedCents >= amountCents
          ? "refunded"
          : "pending",
      rawEventType: "pix",
    };
  }
}

export const efiPixPspAdapter = new EfiPixPspAdapter();
