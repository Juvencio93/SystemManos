/**
 * Caixa Extra v1 — decisão RADIUS do passe pago e da cortesia (PR 3).
 *
 * Base: ARQUITETURA.md §6.2 (tabela de decisão), §14 travas 1, 4 e 5.
 *
 * A decisão é pura (`decidePixRadiusReply`): recebe o estado já resolvido
 * (modo da filial, tipo do grant, estado do passe, política da filial) e
 * devolve a resposta RADIUS — ou `null` (401, o portal pago assume).
 * As leituras de banco vivem nas funções `load*` abaixo; os testes cobrem
 * a decisão pura e os loaders com um admin falso.
 *
 * Regras (§6.2, ordem de avaliação):
 *  1. Sem config de PIX ativa, ou modo GRÁTIS → fluxo atual (lead).
 *  2. Modo PAGO + grant de cortesia válido → 180 s (ou 120 s em backoff,
 *     decidido na emissão do grant e gravado no pending_checkin),
 *     Idle-Timeout 60 s, 2M/2M (trava 1).
 *  3. Modo PAGO + passe `paid` ativo → Session-Timeout =
 *     min(segundos restantes, 7200) — fatiado em no máximo 2 h (trava 4) —,
 *     Idle-Timeout da filial, banda do snapshot do passe.
 *  4. Modo PAGO + passe `paid` vinculado a outro MAC → 401 (resgate).
 *  5. Modo PAGO + sem passe e sem cortesia → 401 (portal pago).
 *  6. Modo PAGO + passe `refunded` → 401.
 *
 * Bypass de limite/cooldown (D11): o grant pago/cortesia NUNCA passa pela
 * finalização de lead de `authorizeHotspotAccess` — não chama
 * `record_hotspot_mac_checkin` nem `check_hotspot_mac_checkin_limit`.
 * E um grant de lead em modo PAGO é negado aqui (caso 5): a sessão
 * gratuita não atravessa a virada para o modo pago.
 */

import {
  resolveBillingUnit,
  getHeadquartersBranchId,
  type BillingUnitRef,
} from "./billing-unit";
import { resolvePaidMode, type PaidMode, type PaidModeSchedule } from "./pix-paid-mode";
import { isPixPspProvider, type PixPspProvider } from "./pix-psp";

/** Re-export: a sede agora vive em `billing-unit.ts` (P1). */
export { getHeadquartersBranchId };

/** Cortesia: 3 min, 2M/2M, Idle-Timeout 180 s (trava 1, §3.2/§6.2). */
export const PIX_GRACE_SESSION_SECONDS = 180;
/** Backoff (trava 5, §8.4): em pico de cortesias não pagas, 3 min → 2 min. */
export const PIX_GRACE_BACKOFF_SESSION_SECONDS = 120;
/**
 * Fluxo prático (06/12): 60 s derrubava a cortesia no meio do pagamento
 * no app do banco (o polling para em 2º plano e o cliente fica parado
 * com calma — senha, Face ID, leitura). 180 s = o teto da sessão: o
 * idle nunca mata a cortesia antes do fim dos 3 min, e o anti-abuso
 * segue no limite de 3 cortesias/1h por aparelho + breaker da filial.
 */
export const PIX_GRACE_IDLE_TIMEOUT_SECONDS = 180;
export const PIX_GRACE_DOWNLOAD_KBPS = 2048;
export const PIX_GRACE_UPLOAD_KBPS = 2048;

/** Fatiamento do Session-Timeout pago em no máximo 2 h (trava 4, §6.2). */
export const PIX_PAID_MAX_SESSION_SECONDS = 7200;

/** Defaults da política da filial quando nada está configurado (§2.1). */
export const PIX_PAID_DEFAULT_IDLE_TIMEOUT_SECONDS = 300;
export const PIX_PAID_DEFAULT_DOWNLOAD_KBPS = 10_000;
export const PIX_PAID_DEFAULT_UPLOAD_KBPS = 3_000;

export type PixGrantKind = "lead" | "pix_grace" | "pix_paid";

export type PixRadiusReply = {
  sessionTimeoutSeconds: number;
  idleTimeoutSeconds: number;
  downloadKbps: number;
  uploadKbps: number;
};

/** O que a decisão precisa saber sobre o passe vinculado ao grant. */
export type PixRadiusPassState = {
  status: "pending" | "paid" | "expired" | "refunded";
  /** Segundos restantes até expires_at (<= 0 quando expirado). */
  secondsLeft: number;
  downloadKbps: number | null;
  uploadKbps: number | null;
} | null;

/**
 * Session-Timeout do passe pago: o menor entre o tempo restante e 2 h.
 * A renovação é transparente: ao expirar a fatia, o cliente reautentica
 * (o grant pix_paid continua válido) enquanto o passe estiver ativo — e é
 * nessa renovação que um estorno derruba o acesso (em no máximo 2 h).
 */
export function slicePaidSessionSeconds(secondsLeft: number): number {
  if (!Number.isFinite(secondsLeft) || secondsLeft <= 0) return 0;
  return Math.min(Math.max(1, Math.floor(secondsLeft)), PIX_PAID_MAX_SESSION_SECONDS);
}

export type PixRadiusDecisionInput = {
  mode: PaidMode;
  grantKind: PixGrantKind;
  /** Passe vinculado ao grant (pelo pending_checkin.pass_id). */
  pass: PixRadiusPassState;
  /**
   * Segundos da cortesia gravados na emissão do grant (180, ou 120 em
   * backoff). Ignorado para grants pagos.
   */
  graceSessionSeconds?: number | null;
  /** Idle-Timeout da política da filial (passe pago herda da filial). */
  branchIdleTimeoutSeconds: number | null;
  /** Banda da filial (fallback quando o snapshot do passe está vazio). */
  branchDownloadKbps: number | null;
  branchUploadKbps: number | null;
};

/**
 * Tabela de decisão §6.2. Devolve a resposta RADIUS ou `null` (401).
 * O caso 4 (passe de outro MAC) não chega aqui: o grant é por MAC e o
 * `authorizeHotspotAccess` já nega o mismatch de MAC antes desta função.
 */
export function decidePixRadiusReply(input: PixRadiusDecisionInput): PixRadiusReply | null {
  // M1: o modo só bloqueia novas vendas/cortesias. Passe já pago é
  // honrado fora do horário pago; cortesia pendente fora do modo, não.
  const paidPass = input.pass?.status === "paid" && input.pass.secondsLeft > 0;
  if (input.mode !== "pago" && !paidPass) return null;
  if (input.grantKind === "lead") return null;

  const pass = input.pass;
  if (!pass) return null;

  // Cortesia: o passe ainda está pendente (não pago). Se o pagamento
  // confirmou durante a cortesia, o passe está `paid` e a resposta é a
  // do passe (caso 3) — a troca de perfil acontece no logout → login
  // local da tela de sucesso (trava 1); sem ele, a cortesia morre em
  // 3 min (idle 60 s) e a próxima autenticação já é a cheia.
  if (input.grantKind === "pix_grace") {
    if (pass.status === "paid" && pass.secondsLeft > 0) {
      return paidReply(input, pass);
    }
    if (pass.status !== "pending") return null;
    const sessionSeconds =
      input.graceSessionSeconds === PIX_GRACE_BACKOFF_SESSION_SECONDS
        ? PIX_GRACE_BACKOFF_SESSION_SECONDS
        : PIX_GRACE_SESSION_SECONDS;
    return {
      sessionTimeoutSeconds: sessionSeconds,
      idleTimeoutSeconds: PIX_GRACE_IDLE_TIMEOUT_SECONDS,
      downloadKbps: PIX_GRACE_DOWNLOAD_KBPS,
      uploadKbps: PIX_GRACE_UPLOAD_KBPS,
    };
  }

  // pix_paid: só autentica com passe pago e dentro da validade.
  if (pass.status !== "paid" || pass.secondsLeft <= 0) return null;
  return paidReply(input, pass);
}

function paidReply(
  input: PixRadiusDecisionInput,
  pass: NonNullable<PixRadiusPassState>,
): PixRadiusReply {
  return {
    sessionTimeoutSeconds: slicePaidSessionSeconds(pass.secondsLeft),
    // M2: idle pago nunca abaixo do da cortesia (180 s).
    idleTimeoutSeconds: Math.max(
      input.branchIdleTimeoutSeconds ?? PIX_PAID_DEFAULT_IDLE_TIMEOUT_SECONDS,
      PIX_GRACE_IDLE_TIMEOUT_SECONDS,
    ),
    downloadKbps: pass.downloadKbps ?? input.branchDownloadKbps ?? PIX_PAID_DEFAULT_DOWNLOAD_KBPS,
    uploadKbps: pass.uploadKbps ?? input.branchUploadKbps ?? PIX_PAID_DEFAULT_UPLOAD_KBPS,
  };
}

// ---------------------------------------------------------------------------
// Config de PIX da filial + decisão de modo (mesma função no portal e no
// RADIUS — §6.1). Fail-open: qualquer falha ou config incompleta devolve
// GRÁTIS; nada pode travar o Wi-Fi gratuito por erro do Caixa Extra.
// ---------------------------------------------------------------------------

export type BranchPixConfigForMode = {
  status: string;
  psp_provider: PixPspProvider | string | null;
  access_token_encrypted: string | null;
  manual_override: boolean;
  auto_schedule: PaidModeSchedule | null;
  timezone: string | null;
};

/**
 * A filial só vende quando o PSP está validado e ativo (Asaas ou Mercado
 * Pago na Entrega 1 — a EFI chega na Entrega 2 e não vende antes disso).
 * Filial sem PSP validado cai no portal gratuito (fail-open, §7.4/§10).
 */
export function isPixConfigSellable(config: BranchPixConfigForMode | null): boolean {
  if (!config) return false;
  if (config.status !== "active") return false;
  if (!isPixPspProvider(config.psp_provider)) return false;
  if (config.psp_provider === "efi") return false;
  if (!config.access_token_encrypted) return false;
  return true;
}

export function resolveBranchPixMode(
  config: BranchPixConfigForMode | null,
  now: Date = new Date(),
): PaidMode {
  if (!config) return "gratis";
  if (!isPixConfigSellable(config)) return "gratis";
  return resolvePaidMode({
    manualOverride: config.manual_override,
    autoSchedule: config.auto_schedule,
    timezone: config.timezone ?? "America/Sao_Paulo",
    now,
  });
}

export const BRANCH_PIX_MODE_COLUMNS =
  "id, company_id, branch_id, status, psp_provider, access_token_encrypted, manual_override, auto_schedule, timezone";

/** Carrega a config de PIX da unidade e resolve o modo (portal e RADIUS).
 * Escopo obrigatório de empresa (P1): a chave do PSP é lida por
 * (company_id, branch_id) — nunca só por branch_id. */
export async function getBranchPixMode(
  admin: any,
  unit: BillingUnitRef,
  now: Date = new Date(),
): Promise<{ mode: PaidMode; config: BranchPixConfigForMode | null }> {
  try {
    const { data, error } = await admin
      .from("branch_pix_configs")
      .select(BRANCH_PIX_MODE_COLUMNS)
      .eq("company_id", unit.companyId)
      .eq("branch_id", unit.branchId)
      .maybeSingle();
    if (error || !data) return { mode: "gratis", config: null };
    const config = data as BranchPixConfigForMode;
    return { mode: resolveBranchPixMode(config, now), config };
  } catch (error) {
    console.error("[pix-radius] branch pix mode error:", error);
    return { mode: "gratis", config: null };
  }
}

/**
 * Origem do modo pago — diz ao portal por que a cobrança está ligada:
 * - "manual": o dono ligou "Ativar cobrança agora" (pago 24h).
 * - "auto": a agenda automática deixou pago fora do horário de funcionamento.
 * - null: modo grátis (a origem não importa).
 *
 * A frase "Wi-Fi grátis em horário de funcionamento" só é verdadeira
 * no automático — no manual ela mentiria para o cliente.
 */
export type PaidModeSource = "manual" | "auto" | null;

/** Origem do modo pago a partir da config que decidiu: manual só quando
    o override está ligado; pago sem override veio da agenda. */
function paidSourceFor(
  mode: PaidMode,
  config: BranchPixConfigForMode | null,
): PaidModeSource {
  if (mode !== "pago") return null;
  return config?.manual_override ? "manual" : "auto";
}

/**
 * Modo pago do alvo do portal (Caixa Extra) — resolvedor compartilhado
 * entre o portal e o RADIUS, para a decisão nunca divergir entre os
 * dois pontos.
 *
 * - Filial → a própria config de PIX.
 * - Empresa (matriz cadastrada sem filial separada) → a config da
 *   filial sede; sem sede ou sem config, GRÁTIS (fail-open).
 * - Evento ou qualquer outro alvo → GRÁTIS.
 */
export async function getPortalPixMode(
  admin: any,
  target: { kind: string; id: string; companyId: string },
  now: Date = new Date(),
): Promise<{ mode: PaidMode; branchId: string | null; config: BranchPixConfigForMode | null; paidSource: PaidModeSource }> {
  if (target.kind !== "branch" && target.kind !== "company") {
    return { mode: "gratis", branchId: null, config: null, paidSource: null };
  }
  // A unidade de cobrança é a mesma nos dois alvos: filial → ela mesma;
  // empresa → a filial sede. Sem unidade (empresa sem sede), GRÁTIS.
  const unit = await resolveBillingUnit(admin, {
    companyId: target.companyId,
    branchId: target.kind === "branch" ? target.id : null,
  });
  if (!unit) return { mode: "gratis", branchId: null, config: null, paidSource: null };
  const { mode, config } = await getBranchPixMode(admin, unit, now);
  return { mode, branchId: unit.branchId, config, paidSource: paidSourceFor(mode, config) };
}

/**
 * Item 13/M19 — o portal grátis só é exibido quando o modo era grátis no
 * carregamento da página. Quem preencheu o formulário e envia depois da
 * virada (ex.: 18:00) teria o grant de lead emitido e o login na RB
 * recusado (401), sem nenhuma explicação. Checar o modo antes de emitir
 * o grant e recusar com erro leigo. Fail-open: erro de infra (banco
 * fora) deixa passar como hoje — o RADIUS continua barrando.
 */
export async function assertFreePortalMode(
  admin: any,
  target: { kind: string; id: string; companyId: string },
  now: Date = new Date(),
): Promise<void> {
  let mode: PaidMode = "gratis";
  try {
    mode = (await getPortalPixMode(admin, target, now)).mode;
  } catch (error) {
    console.error("[submitPortalLead] mode check unavailable:", error);
    return;
  }
  if (mode === "pago") {
    throw new Error("O Wi-Fi grátis acabou de encerrar — agora é pago.");
  }
}

// ---------------------------------------------------------------------------
// Passe vinculado a um grant (pending_checkin.pass_id)
// ---------------------------------------------------------------------------

export type PixRadiusPassRow = {
  id: string;
  status: "pending" | "paid" | "expired" | "refunded";
  download_kbps: number | null;
  upload_kbps: number | null;
  expires_at: string | null;
};

export async function findPixPassById(
  admin: any,
  passId: string,
): Promise<PixRadiusPassRow | null> {
  const { data, error } = await admin
    .from("wifi_paid_passes")
    .select("id, status, download_kbps, upload_kbps, expires_at")
    .eq("id", passId)
    .maybeSingle();
  if (error || !data) return null;
  return data as PixRadiusPassRow;
}

export function toPixRadiusPassState(
  pass: PixRadiusPassRow | null,
  now: Date = new Date(),
): PixRadiusPassState {
  if (!pass) return null;
  const expiresMs = pass.expires_at ? Date.parse(pass.expires_at) : NaN;
  return {
    status: pass.status,
    secondsLeft: Number.isFinite(expiresMs)
      ? Math.max(0, Math.floor((expiresMs - now.getTime()) / 1000))
      : 0,
    downloadKbps: pass.download_kbps,
    uploadKbps: pass.upload_kbps,
  };
}
