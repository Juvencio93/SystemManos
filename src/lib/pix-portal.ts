/**
 * Caixa Extra v1 — helpers puros do portal pago (PR 3).
 *
 * Sem imports de servidor: formatação de planos/preços, construção das
 * URLs locais da RB (logout → login, trava 1) e normalização do código de
 * resgate (trava 3). Testado em `pix-portal.test.ts`.
 */

export const RESCUE_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const RESCUE_CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/;

/** "1 hora", "3 horas", "24 horas", "30 minutos", "90 minutos". */
export function formatPaidPlanDuration(durationMinutes: number): string {
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) return "";
  if (durationMinutes < 60) {
    return durationMinutes === 1 ? "1 minuto" : `${durationMinutes} minutos`;
  }
  if (durationMinutes % 60 === 0) {
    const hours = durationMinutes / 60;
    return hours === 1 ? "1 hora" : `${hours} horas`;
  }
  const hours = Math.floor(durationMinutes / 60);
  const minutes = durationMinutes % 60;
  return `${hours}h${String(minutes).padStart(2, "0")}`;
}

/** 500 → "R$ 5,00"; 1050 → "R$ 10,50". */
export function formatPaidPlanPrice(amountCents: number): string {
  const value = (Number.isFinite(amountCents) ? amountCents : 0) / 100;
  return `R$ ${value.toFixed(2).replace(".", ",")}`;
}

/** 20000/10000 → "20M down / 10M up"; null → "velocidade da unidade". */
export function formatPaidPlanSpeed(
  downloadKbps: number | null,
  uploadKbps: number | null,
): string {
  if (downloadKbps == null && uploadKbps == null) return "velocidade da unidade";
  const down = downloadKbps != null ? `${Math.round(downloadKbps / 1000)}M down` : null;
  const up = uploadKbps != null ? `${Math.round(uploadKbps / 1000)}M up` : null;
  return [down, up].filter(Boolean).join(" / ");
}

/** 3661 → "1h01min"; 300 → "5min"; 45 → "45s". */
export function formatSecondsLeft(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h${String(rest).padStart(2, "0")}min`;
}

// ---------------------------------------------------------------------------
// URLs locais da RB — trava 1 (logout → login local, nunca fetch)
// ---------------------------------------------------------------------------

export type RouterLoginCredentials = {
  username: string;
  password: string;
  destination?: string | null | undefined;
};

/** Só um IP privado pode ser o gateway local da RB (mesma regra do `safeHotspotLoginUrl`). */
function isPrivateHotspotHost(hostname: string): boolean {
  return (
    /^10\./.test(hostname) ||
    /^192\.168\./.test(hostname) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(hostname)
  );
}

/**
 * URL de login da RB com as credenciais no hash — o mesmo mecanismo do
 * fluxo gratuito (`PortalSuccess`): navegação top-level para a página
 * local da RB, que lê o hash e envia o formulário para o RouterOS.
 * Nunca fetch (Mixed Content: o portal é HTTPS e a RB é HTTP local).
 */
export function buildRouterLoginUrl(
  loginOnlyUrl: string,
  credentials: RouterLoginCredentials,
): string | null {
  try {
    const url = new URL(loginOnlyUrl);
    if (!isPrivateHotspotHost(url.hostname)) return null;
    if (url.pathname !== "/login") return null;
    const handoff = new URLSearchParams({
      u: credentials.username,
      p: credentials.password,
      ...(credentials.destination ? { dst: credentials.destination } : {}),
    });
    url.hash = handoff.toString();
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * URL de logout da RB, derivada do link-login-only: o mesmo host local,
 * `/login` → `/logout`. O gateway é o do kit atual (ex.: 192.168.88.1) —
 * nunca o 10.5.50.1 de exemplo do Gemini.
 *
 * Comportamento do RouterOS: com sessão ativa, o logout derruba a sessão
 * e redireciona para a página de login; sem sessão, mostra a página de
 * logout e redireciona para o login do mesmo jeito. Nos dois casos o
 * visitante volta ao portal pago, que reconecta sozinho quando há passe
 * ativo (retorno cativo).
 */
export function buildRouterLogoutUrl(loginOnlyUrl: string): string | null {
  try {
    const url = new URL(loginOnlyUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!isPrivateHotspotHost(url.hostname)) return null;
    if (url.pathname !== "/login") return null;
    url.pathname = "/logout";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Código de resgate — trava 3
// ---------------------------------------------------------------------------

/**
 * Normaliza o código digitado: maiúsculas, sem traço/espaço (aceita
 * "K7M9-P2X4" e "k7m9p2x4"). Devolve null quando não tem 8 caracteres do
 * alfabeto Base32 sem ambiguidade (sem 0/O/1/I).
 */
export function normalizeRescueCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return RESCUE_CODE_RE.test(clean) ? clean : null;
}

/** Exibição do código: "K7M9P2X4" → "K7M9-P2X4". */
export function formatRescueCode(code: string | null): string {
  if (!code || code.length !== 8) return code ?? "";
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

// ---------------------------------------------------------------------------
// Fluxo prático (ordem dele, 06/12) — decisões do portal pago que vivem
// aqui para serem testadas sem DOM: o componente só as aplica.
// ---------------------------------------------------------------------------

/**
 * Troca automática para a velocidade cheia após o pagamento (trava 1).
 * 3 s bastam: o código de resgate já é exibido depois, na tela de
 * já-pago — esperar 8 s olhando para a tela de sucesso não ajuda o
 * cliente a pagar mais rápido.
 */
export const SUCCESS_CHAIN_COUNTDOWN_SECONDS = 3;

/**
 * Polling leve do status do pagamento enquanto o QR/aguardo está aberto
 * (PR 1): 4 s detecta o "pago" em segundos sem martelar o rate limit da
 * rota de status (1 req/2 s). O debate da montagem pediu 3–5 s.
 */
export const PAID_PORTAL_POLL_INTERVAL_MS = 4000;

/**
 * Tempo visível da tela "Pagamento confirmado — liberando" antes de
 * navegar para a RB (PR 1): o cliente precisa VER a troca acontecendo —
 * sem esse respiro, a navegação direta mostrava a página da RB sem
 * nenhum feedback. 800 ms é só o respiro visual; a troca em si é a
 * navegação logout → login na RB (trava 1).
 */
export const PAID_PORTAL_RELEASE_DELAY_MS = 800;

/** QR salvo na sessionStorage para restaurar após o login de cortesia. */
export type SavedPixQr = {
  txid: string;
  pixPayload: string;
  pixQrImage: string | null;
  qrExpiresAt: string;
  planName: string;
  amountCents: number;
};

/**
 * Restaura o QR salvo (sessionStorage) após o login de cortesia
 * (?pix=txid). Devolve null quando não há nada salvo, o JSON está
 * corrompido, o txid não bate ou faltam os campos do QR — nesse caso o
 * portal rebusca o payload no servidor (showQrAgain) em vez de deixar
 * a tela de aguardo sem o código. O iOS perde a sessionStorage na
 * troca CNA→Safari, então "sem QR salvo" é caminho normal, não erro.
 */
export function restoreSavedQr(raw: string | null, txid: string): SavedPixQr | null {
  if (!raw) return null;
  let saved: unknown;
  try {
    saved = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!saved || typeof saved !== "object") return null;
  const candidate = saved as Partial<SavedPixQr>;
  if (candidate.txid !== txid) return null;
  if (
    typeof candidate.pixPayload !== "string" ||
    candidate.pixPayload.length === 0 ||
    typeof candidate.qrExpiresAt !== "string" ||
    typeof candidate.planName !== "string" ||
    typeof candidate.amountCents !== "number"
  ) {
    return null;
  }
  return {
    txid: candidate.txid,
    pixPayload: candidate.pixPayload,
    pixQrImage: typeof candidate.pixQrImage === "string" ? candidate.pixQrImage : null,
    qrExpiresAt: candidate.qrExpiresAt,
    planName: candidate.planName,
    amountCents: candidate.amountCents,
  };
}

/**
 * Volta do app do banco já pago: pula a contagem e troca direto para a
 * velocidade cheia quando a cortesia já expirou (não há sessão de 2M
 * para trocar — esperar a contagem é ficar olhando para a tela de
 * sucesso sem motivo). Com a cortesia ainda ativa, a contagem normal
 * vale (o cliente vê o código de resgate antes da troca).
 */
export function shouldSkipSuccessChain(graceActive: boolean): boolean {
  return !graceActive;
}

/**
 * Tela "Você já tem Wi-Fi pago": tenta o login sozinho quando há
 * link-login-only (do handoff ou da URL) — sem retorno cativo, a
 * tentativa ainda vale: o servidor valida o handoff e, se a sessão
 * expirou, a tela diz para desligar e ligar o Wi-Fi. Sem
 * link-login-only não há para onde navegar: não tenta.
 */
export function shouldAutoConnectPaid(hasActivePass: boolean, loginOnlyUrl: string | null): boolean {
  return hasActivePass && typeof loginOnlyUrl === "string" && loginOnlyUrl.length > 0;
}
