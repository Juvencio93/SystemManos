/**
 * Caixa Extra v1 — portal pago (PR 3).
 *
 * Fluxo (§4 da spec): planos ativos → aviso LGPD → QR PIX (10 min) →
 * "Gerar código PIX" (a cortesia de 3 min libera JÁ ao gerar, com login
 * na RB para abrir a internet) → "Copiar código PIX" (tentativa de novo) → polling a cada 4 s +
 * "Já paguei, verificar agora" → sucesso (tempo restante + código de
 * resgate) → logout → login local na RB (trava 1).
 *
 * Regras de navegação (Mixed Content): o portal é HTTPS e a RB é HTTP
 * local — nenhuma chamada vai por fetch para a RB. Tudo é navegação
 * top-level (`window.location.replace`) para o link-login-only /
 * link-logout, com as credenciais no hash (o mesmo mecanismo do fluxo
 * gratuito). O retorno cativo (handoff fresco + passe ativo) reconecta
 * sozinho — é a renovação transparente da fatia de 2 h.
 *
 * O comprador nunca preenche o portal padrão e nunca vira lead.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  Clock3,
  Copy,
  KeyRound,
  Loader2,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Wifi,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  defaultPortalAppearance,
  type PortalAppearance,
} from "@/lib/campaign-appearance";
import { portalTheme } from "@/lib/portal-theme";
import { normalizeUrl } from "@/lib/url-utils";
import {
  buildRouterLoginUrl,
  buildRouterLogoutUrl,
  formatPaidPlanDuration,
  formatPaidPlanPrice,
  formatPaidPlanSpeed,
  formatRescueCode,
  formatSecondsLeft,
  PAID_PORTAL_POLL_INTERVAL_MS,
  PAID_PORTAL_RELEASE_DELAY_MS,
  restoreSavedQr,
  shouldAutoConnectPaid,
  shouldSkipSuccessChain,
  SUCCESS_CHAIN_COUNTDOWN_SECONDS,
  type SavedPixQr,
} from "@/lib/pix-portal";
import type { PaidPortalData, PaidPortalPlan } from "@/lib/portal.functions";

const LGPD_NOTICE =
  "Para liberar seu acesso, guardamos o identificador do aparelho (MAC), o IP, a hora e o código da compra. Esses dados servem só para executar o acesso que você contratou e para a guarda obrigatória do registro de conexão por 12 meses (Lei 12.965/2014 — Marco Civil da Internet). Nada vai para marketing e você não vira contato da empresa.";

type PortalIdentity = {
  companyName: string;
  name: string;
  location: string | null;
  logoUrl: string | null;
  redirectUrl: string | null;
  appearance: PortalAppearance;
  resellerBrandName: string | null;
  paid: PaidPortalData;
};

type QrState = SavedPixQr;

type PaidSuccess = {
  txid: string;
  planName: string | null;
  expiresAt: string | null;
  passSecondsLeft: number;
  rescueCode: string | null;
};

/** Resposta de GET /api/pix-pass/status (PublicPixPassStatus). */
type PixStatusData = {
  status: string;
  planName: string | null;
  expiresAt: string | null;
  passSecondsLeft: number;
  rescueCode: string | null;
  qrSecondsLeft: number;
  pixPayload: string | null;
  pixQrImage: string | null;
  amountCents: number | null;
  qrExpiresAt: string | null;
};

type ApiResult = { ok: boolean; data: any; error: string | null; networkError?: boolean };

async function postJson(url: string, body: unknown, timeoutMs?: number): Promise<ApiResult> {
  const controller = timeoutMs ? new AbortController() : null;
  const timer = controller ? window.setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      ...(controller ? { signal: controller.signal } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        data: null,
        error:
          (data as { error?: string })?.error ??
          "Sistema indisponível no momento. Tente de novo em instantes.",
      };
    }
    return { ok: true, data, error: null };
  } catch {
    return { ok: false, data: null, error: "Sistema indisponível no momento. Tente de novo em instantes." };
  } finally {
    if (timer !== null) window.clearTimeout(timer);
  }
}

async function getJson(url: string): Promise<ApiResult> {
  try {
    const res = await fetch(url);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        data: null,
        error:
          (data as { error?: string })?.error ??
          "Sistema indisponível no momento. Tente de novo em instantes.",
      };
    }
    return { ok: true, data, error: null };
  } catch {
    // Fase 2 (auditoria A9): o fetch em si falhou (sem internet) — não é
    // erro do servidor. O polling distingue para avisar a queda.
    return { ok: false, data: null, error: "Sistema indisponível no momento. Tente de novo em instantes.", networkError: true };
  }
}

async function copyText(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = value;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(area);
      return ok;
    } catch {
      return false;
    }
  }
}

function detectDevice(userAgent: string) {
  const ua = userAgent.toLowerCase();
  if (ua.includes("android")) return "android";
  if (/iphone|ipad|ipod/.test(ua)) return "ios";
  if (/mobi/.test(ua)) return "mobile";
  return "desktop";
}

function readHandoffCookie(): string | null {
  try {
    const raw = document.cookie
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("manos_hotspot_handoff="))
      ?.slice("manos_hotspot_handoff=".length);
    return raw ? decodeURIComponent(raw) : null;
  } catch {
    return null;
  }
}

function readUrlParam(name: string): string | null {
  try {
    return new URLSearchParams(window.location.search).get(name);
  } catch {
    return null;
  }
}

function qrImageSrc(pixQrImage: string | null): string | null {
  if (!pixQrImage) return null;
  return pixQrImage.startsWith("data:") ? pixQrImage : `data:image/png;base64,${pixQrImage}`;
}

const QR_SESSION_KEY = (txid: string) => `manos:pix:qr:${txid}`;
// Fase 2 (auditoria M15): a cortesia concedida (instante + duração) para
// reconstruir o contador no retorno do login da RB — o estado React morre
// na navegação, e sem ele o cliente não vê quanto tempo resta para pagar.
const GRACE_SESSION_KEY = (txid: string) => `manos:pix:grace:${txid}`;

export function PaidPortalPage({ portal, slug }: { portal: PortalIdentity; slug: string }) {
  const paid = portal.paid;
  const theme = portalTheme(portal.appearance);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Dados do handoff cativo (loader, com retaguarda na URL/cookie).
  const mac = useMemo(
    () => paid.hotspot.mac ?? readUrlParam("mac") ?? readUrlParam("client_mac"),
    [paid.hotspot.mac],
  );
  const loginOnlyUrl = useMemo(
    () => paid.hotspot.loginOnlyUrl ?? readUrlParam("link-login-only"),
    [paid.hotspot.loginOnlyUrl],
  );
  const handoffId = useMemo(
    () => paid.hotspot.handoffId ?? readHandoffCookie(),
    [paid.hotspot.handoffId],
  );
  const destination = useMemo(
    () => normalizeUrl(portal.redirectUrl) ?? undefined,
    [portal.redirectUrl],
  );

  const [view, setView] = useState<"plans" | "qr" | "waiting" | "success" | "redeem" | "alreadyPaid">(() => {
    if (paid.salesPaused) return "plans";
    if (paid.activePaidPass) return "alreadyPaid";
    // Retorno do login de cortesia (?pix=txid): volta ao aguardo do pagamento.
    try {
      return new URLSearchParams(window.location.search).get("pix") ? "waiting" : "plans";
    } catch {
      return "plans";
    }
  });
  const [selectedPlan, setSelectedPlan] = useState<PaidPortalPlan | null>(null);
  const [creating, setCreating] = useState(false);
  const [qr, setQr] = useState<QrState | null>(null);
  const [copiedPix, setCopiedPix] = useState(false);
  const [showManualPix, setShowManualPix] = useState(false);
  const [grace, setGrace] = useState<{ active: boolean; sessionSeconds: number; grantedAtMs: number } | null>(null);
  const [grantingGrace, setGrantingGrace] = useState(false);
  // Fase 2 (auditoria A7): a cortesia foi negada (limite, breaker,
  // handoff) — a tela do QR não pode afirmar que está liberada.
  const [graceDenied, setGraceDenied] = useState(false);
  // Fase 2 (auditoria A9): falhas de rede seguidas no polling — a
  // cortesia pode ter caído no meio do pagamento sem nenhum aviso.
  const [offlinePolls, setOfflinePolls] = useState(0);
  const [showingQr, setShowingQr] = useState(false);
  const [waitingTxid, setWaitingTxid] = useState<string | null>(() => readUrlParam("pix"));
  const [waitingQrSecondsLeft, setWaitingQrSecondsLeft] = useState<number | null>(null);
  const [success, setSuccess] = useState<PaidSuccess | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [chainIn, setChainIn] = useState<number | null>(null);
  const [connecting, setConnecting] = useState(false);
  // PR 1 — tela "Pagamento confirmado — liberando": a troca para a
  // velocidade cheia mostra o estado antes de navegar para a RB.
  const [releasing, setReleasing] = useState(false);
  const releaseTimer = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (releaseTimer.current !== null) window.clearTimeout(releaseTimer.current);
    };
  }, []);
  // Fluxo prático (06/12): a falha da reconexão do já-pago aparece NA
  // TELA (não some como toast) — quase sempre a saída é desligar e
  // ligar o Wi-Fi (a mensagem do servidor já diz isso).
  const [alreadyPaidError, setAlreadyPaidError] = useState<string | null>(null);
  const [redeemCode, setRedeemCode] = useState("");
  const [redeeming, setRedeeming] = useState(false);
  const autoLoginTried = useRef(false);

  const qrSecondsLeft = useMemo(() => {
    if (!qr) return 0;
    return Math.max(0, Math.floor((Date.parse(qr.qrExpiresAt) - nowMs) / 1000));
  }, [qr, nowMs]);

  const graceSecondsLeft = useMemo(() => {
    if (!grace) return 0;
    return Math.max(0, grace.sessionSeconds - Math.floor((nowMs - grace.grantedAtMs) / 1000));
  }, [grace, nowMs]);

  // A cortesia expirou: o visitante volta ao portal pago ou, se pagou, à tela de sucesso.
  useEffect(() => {
    if (!grace || graceSecondsLeft > 0) return;
    setGrace(null);
    try {
      window.sessionStorage.removeItem(GRACE_SESSION_KEY(waitingTxid ?? qr?.txid ?? ""));
    } catch {
      // Sem armazenamento: nada para limpar.
    }
  }, [grace, graceSecondsLeft]);

  const successSecondsLeft = useMemo(() => {
    if (!success?.expiresAt) return 0;
    return Math.max(0, Math.floor((Date.parse(success.expiresAt) - nowMs) / 1000));
  }, [success, nowMs]);

  const alreadyPaidSecondsLeft = useMemo(() => {
    if (!paid.activePaidPass?.expiresAt) return 0;
    return Math.max(0, Math.floor((Date.parse(paid.activePaidPass.expiresAt) - nowMs) / 1000));
  }, [paid.activePaidPass, nowMs]);

  // Item 13/M17 — minutos até o Wi-Fi ficar grátis (só no pago automático).
  // Null quando não há próxima abertura ou ela já passou.
  const minutesToFree = useMemo(() => {
    if (!paid.nextFreeAt) return null;
    const ms = Date.parse(paid.nextFreeAt) - nowMs;
    if (ms <= 0) return null;
    return Math.ceil(ms / 60000);
  }, [paid.nextFreeAt, nowMs]);

  // Restaura o QR após o login de cortesia (?pix=txid): o payload fica na
  // sessionStorage. Sem ele (iOS CNA→Safari perde o storage na troca de
  // app), rebusca o QR no servidor sozinho — esperar o toque em "Mostrar
  // meu QR novamente" deixava o cliente sem o código na hora de pagar.
  useEffect(() => {
    if (view !== "waiting") return;
    const txid = waitingTxid;
    if (!txid) {
      setView("plans");
      return;
    }
    let restoredQr = false;
    try {
      const saved = restoreSavedQr(window.sessionStorage.getItem(QR_SESSION_KEY(txid)), txid);
      if (saved) {
        setQr(saved);
        restoredQr = true;
      }
    } catch {
      // Sem armazenamento: segue sem o QR salvo.
    }
    // Fase 2 (auditoria M15): reconstrói o contador da cortesia a partir
    // do instante concedido (persistido junto com o QR) — sem isso o
    // cliente nunca via quanto tempo restava para pagar.
    try {
      const rawGrace = window.sessionStorage.getItem(GRACE_SESSION_KEY(txid));
      if (rawGrace) {
        const saved = JSON.parse(rawGrace) as { grantedAtMs: number; sessionSeconds: number };
        if (
          Number.isFinite(saved.grantedAtMs) &&
          Number.isFinite(saved.sessionSeconds) &&
          saved.grantedAtMs + saved.sessionSeconds * 1000 > Date.now()
        ) {
          setGrace({ active: true, sessionSeconds: saved.sessionSeconds, grantedAtMs: saved.grantedAtMs });
        } else {
          window.sessionStorage.removeItem(GRACE_SESSION_KEY(txid));
        }
      }
    } catch {
      // Sem cortesia salva: segue sem o contador.
    }
    if (restoredQr) {
      void refreshStatus(txid, false, true);
    } else {
      // Sem QR salvo: o showQrAgain rebusca o payload no servidor (com
      // handoff) e já trata pago/expirado — sem o refreshStatus junto
      // para não bater 2 vezes no rate limit da rota de status.
      void showQrAgain();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  // Última verificação (qualquer origem): a volta do app do banco dispara
  // visibilitychange + focus quase juntos, e o polling de 4 s pode cair
  // em cima — sem esse debounce o 2º pedido bate no rate limit (1 req/2 s)
  // e o usuário via o toast "Aguarde um instante" sem ter feito nada.
  const lastStatusCheckMs = useRef(0);

  const refreshStatus = useCallback(
    async (txid: string, force = false, silent = false): Promise<boolean> => {
      lastStatusCheckMs.current = Date.now();
      // Handoff junto (Fase 1, A2): sem ele, o status volta sem o
      // código de resgate — o txid sozinho não prova vínculo com o passe.
      const res = await getJson(
        `/api/pix-pass/status?txid=${encodeURIComponent(txid)}${force ? "&force=1" : ""}${handoffId ? `&handoff=${encodeURIComponent(handoffId)}` : ""}`,
      );
      if (!res.ok) {
        // Fase 2 (auditoria A9): falha de rede no polling (a internet
        // caiu — p. ex. a cortesia morreu no idle-timeout no meio do
        // pagamento). Conta as seguidas; 2+ mostram o aviso na tela. Um
        // erro HTTP do servidor não é queda de internet: não conta.
        if (res.networkError) setOfflinePolls((count) => count + 1);
        if (res.error && !silent) toast.error(res.error);
        return false;
      }
      setOfflinePolls(0);
      const data = res.data as PixStatusData;
      if (data.status === "paid") {
        setSuccess({
          txid,
          planName: data.planName,
          expiresAt: data.expiresAt,
          passSecondsLeft: data.passSecondsLeft,
          rescueCode: data.rescueCode,
        });
        setView("success");
        setChainIn(SUCCESS_CHAIN_COUNTDOWN_SECONDS);
        return true;
      }
      if (data.status === "expired" || data.status === "refunded") {
        toast.error(
          data.status === "expired"
            ? "Este código expirou — gere um novo."
            : "Este pagamento foi estornado. Gere um novo código se quiser comprar de novo.",
        );
        setQr(null);
        setGrace(null);
        setWaitingQrSecondsLeft(null);
        setView("plans");
        return false;
      }
      setWaitingQrSecondsLeft(data.qrSecondsLeft ?? null);
      return false;
    },
    [handoffId],
  );

  const pollTxid = qr?.txid ?? (view === "waiting" ? waitingTxid : null);

  // Polling de status a cada 4 s enquanto o QR está aberto (§5.1).
  useEffect(() => {
    if ((view !== "qr" && view !== "waiting") || !pollTxid) return;
    const timer = window.setInterval(() => {
      void refreshStatus(pollTxid, false, true);
    }, PAID_PORTAL_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [view, pollTxid, refreshStatus]);

  // Volta do app do banco: o iOS suspende os timers da página enquanto o
  // cliente paga fora dela, então o polling para — ao voltar, verifica na
  // hora (force) em vez de esperar o próximo ciclo. Sem isso, o pagamento
  // confirmado lá fora nunca vira tela de sucesso aqui. Já pago + cortesia
  // expirada: troca direto para a velocidade cheia, sem a contagem.
  useEffect(() => {
    if ((view !== "qr" && view !== "waiting") || !pollTxid) return;
    const onReturn = async () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastStatusCheckMs.current < 3000) return;
      const paidNow = await refreshStatus(pollTxid, true, true);
      if (paidNow && shouldSkipSuccessChain(Boolean(grace))) {
        setChainIn(null);
        switchToFullSpeed();
      }
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, pollTxid, refreshStatus, grace]);

  // Fase 0 (auditoria C3): a expiração do QR NÃO é decidida pelo relógio
  // local. O status do servidor verifica o pagamento na API do PSP antes
  // da expiração preguiçosa, e o cron/reconexão baixam pagamentos tardios
  // por até 2 h — declarar "expirou" aqui empurrava quem pagou no minuto
  // 11 a gerar outro QR e pagar de novo. Quem declara "expirou" é o
  // servidor, no refreshStatus (status === "expired"), e o polling de 4 s
  // continua enquanto a tela de aguardo estiver aberta.

  // Contagem da troca automática para a velocidade cheia (trava 1).
  useEffect(() => {
    if (view !== "success" || chainIn === null) return;
    if (chainIn <= 0) {
      setChainIn(null);
      switchToFullSpeed();
      return;
    }
    const timer = window.setTimeout(() => setChainIn((current) => (current === null ? null : current - 1)), 1000);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, chainIn]);

  // Retorno cativo com passe ativo: reconecta sozinho (renovação). Sem
  // retorno cativo, tenta mesmo assim quando há link-login-only (do
  // handoff ou da URL) — o servidor valida o handoff; se a sessão
  // expirou, a falha aparece na tela (não some como toast).
  useEffect(() => {
    if (!shouldAutoConnectPaid(Boolean(paid.activePaidPass), loginOnlyUrl)) return;
    if (view !== "alreadyPaid" || !paid.activePaidPass) return;
    if (autoLoginTried.current) return;
    autoLoginTried.current = true;
    void connectPaid(paid.activePaidPass.txid, "direct");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  const switchToFullSpeed = useCallback(() => {
    if (releasing) return;
    if (!loginOnlyUrl) {
      toast.error("Não consegui encontrar o endereço local da rede. Desligue e ligue o Wi-Fi e tente de novo.");
      return;
    }
    const logoutUrl = buildRouterLogoutUrl(loginOnlyUrl);
    if (!logoutUrl) {
      toast.error("Não consegui encontrar o endereço local da rede. Desligue e ligue o Wi-Fi e tente de novo.");
      return;
    }
    // PR 1 — primeiro mostra "Pagamento confirmado — liberando" e só
    // depois navega: sem esse respiro o cliente caía direto na página
    // da RB sem nenhum feedback da troca. Logout → login local na RB
    // (trava 1): derruba a sessão de cortesia 2M e abre a sessão cheia.
    // O retorno cativo reconecta sozinho.
    setReleasing(true);
    // C1/M6: emite o grant pago ANTES do logout — a sessão paga não pode
    // depender só do retorno cativo reabrir e reconhecer o passe. Se a
    // emissão falhar, o logout segue (DM/reconciliação cobrem) e o
    // retorno cativo continua como plano B.
    const txid = qr?.txid ?? waitingTxid;
    const emitPaidGrant = txid && mac
      ? postJson("/api/pix-pass/grant-paid", {
          txid,
          macAddress: mac,
          ...(handoffId ? { handoff: handoffId } : {}),
        }).catch(() => null)
      : Promise.resolve(null);
    releaseTimer.current = window.setTimeout(() => {
      void emitPaidGrant.then(() => window.location.replace(logoutUrl));
    }, PAID_PORTAL_RELEASE_DELAY_MS);
  }, [loginOnlyUrl, releasing, qr, waitingTxid, mac, handoffId]);

  async function connectPaid(txid: string, mode: "direct" | "logout") {
    if (!mac) {
      setAlreadyPaidError("Não consegui identificar o aparelho. Desligue e ligue o Wi-Fi e tente de novo.");
      return;
    }
    setAlreadyPaidError(null);
    setConnecting(true);
    try {
      const res = await postJson("/api/pix-pass/grant-paid", {
        txid,
        macAddress: mac,
        ...(handoffId ? { handoff: handoffId } : {}),
      });
      if (!res.ok) {
        // Falha na reconexão do já-pago: mostra na tela, não some como
        // toast — a saída é quase sempre desligar e ligar o Wi-Fi (a
        // mensagem do servidor já diz isso quando a sessão expirou).
        setAlreadyPaidError(
          res.error ?? "Não consegui liberar o acesso. Desligue e ligue o Wi-Fi e tente de novo.",
        );
        return;
      }
      const loginUrl = buildRouterLoginUrl(res.data.loginUrl, {
        username: res.data.username,
        password: res.data.password,
        destination,
      });
      if (!loginUrl) {
        toast.error("Não consegui encontrar o endereço local da rede. Desligue e ligue o Wi-Fi e tente de novo.");
        return;
      }
      if (mode === "direct") {
        window.location.replace(loginUrl);
        return;
      }
      const logoutUrl = buildRouterLogoutUrl(res.data.loginUrl);
      window.location.replace(logoutUrl ?? loginUrl);
    } finally {
      setConnecting(false);
    }
  }

  /**
   * Cortesia (3 min a 2M): concede o grant e leva o navegador ao login da
   * RB, que abre a internet para pagar — e volta ao portal (?pix=txid) com
   * o QR em aguardo. Ordem dele (06/12): a cortesia libera JÁ ao gerar o
   * código PIX, não só ao copiar. O botão de copiar continua chamando como
   * tentativa de novo (o servidor retoma o grant ativo e reabre o login).
   * Retorna true quando navegou ao login da RB.
   */
  async function requestGrace(txid: string, source: "generate" | "copy"): Promise<boolean> {
    if (grace || grantingGrace) return true;
    if (!mac) return false;
    setGrantingGrace(true);
    try {
      // Timeout: na tela cativa do Android a requisição pode pendurar —
      // sem teto, grantingGrace ficava true para sempre e travava a tela.
      const res = await postJson(
        "/api/pix-pass/grant-grace",
        {
          txid,
          macAddress: mac,
          ...(handoffId ? { handoff: handoffId } : {}),
        },
        8_000,
      );
      if (!res.ok) {
        // Sem cortesia, o QR continua valendo: paga por 4G ou outro celular.
        // Fase 2 (auditoria M13/A7): o motivo específico da negação (limite
        // por aparelho, breaker da filial) já existe no servidor — o toast
        // do "Gerar" ignorava e mandava tentar de novo em loop.
        setGraceDenied(true);
        toast.error(
          res.error ??
            (source === "generate"
              ? "O código PIX está pronto, mas a internet de 3 minutos não liberou agora — toque em “Copiar código PIX” para tentar de novo."
              : "A cortesia não foi liberada agora — você ainda pode pagar com outro celular ou pelo 4G."),
        );
        return false;
      }
      const grantedAtMs = Date.now();
      setGraceDenied(false);
      setGrace({
        active: true,
        sessionSeconds: res.data.sessionSeconds ?? 180,
        grantedAtMs,
      });
      // Fase 2 (auditoria M15): persiste a cortesia junto com o QR — o
      // estado React morre na navegação ao login da RB e o contador
      // precisa renascer no retorno (?pix=txid).
      try {
        window.sessionStorage.setItem(
          GRACE_SESSION_KEY(txid),
          JSON.stringify({ grantedAtMs, sessionSeconds: res.data.sessionSeconds ?? 180 }),
        );
      } catch {
        // Sem armazenamento: o contador não renasce no retorno.
      }
      const loginUrl = buildRouterLoginUrl(res.data.loginUrl, {
        username: res.data.username,
        password: res.data.password,
        destination: `${window.location.origin}/portal/${encodeURIComponent(slug)}?pix=${encodeURIComponent(txid)}`,
      });
      if (!loginUrl) {
        toast.error("Cortesia liberada, mas não consegui abrir a rede. Desligue e ligue o Wi-Fi.");
        return false;
      }
      window.location.replace(loginUrl);
      return true;
    } finally {
      setGrantingGrace(false);
    }
  }

  async function createCharge(plan: PaidPortalPlan) {
    if (!mac) {
      toast.error("Para comprar, conecte-se ao Wi-Fi do local e abra o portal novamente.");
      return;
    }
    setCreating(true);
    try {
      const res = await postJson("/api/pix-pass/create", {
        branchId: paid.branchId,
        planId: plan.id,
        macAddress: mac,
        deviceType: detectDevice(navigator.userAgent),
        // Fase 2 (auditoria A8): o handoff vai junto para o servidor
        // validar a sessão antes de gerar a cobrança.
        ...(handoffId ? { handoff: handoffId } : {}),
      });
      if (!res.ok) {
        toast.error(res.error ?? "Não consegui gerar o PIX agora — tente de novo.");
        return;
      }
      // Fase 0 (auditoria C4): o servidor devolveu o QR já gerado para
      // este aparelho — avisa para não pagar de novo.
      if (res.data.reused) {
        toast.success(
          `Você já tem um código gerado para ${res.data.planName} — use o mesmo código, sem pagar de novo.`,
        );
      }
      const nextQr: QrState = {
        txid: res.data.txid,
        pixPayload: res.data.pixPayload,
        pixQrImage: res.data.pixQrImage ?? null,
        qrExpiresAt: res.data.qrExpiresAt,
        planName: res.data.planName,
        amountCents: res.data.amountCents,
      };
      setQr(nextQr);
      setCopiedPix(false);
      setShowManualPix(false);
      setGrace(null);
      setGraceDenied(false);
      setView("qr");
      try {
        window.sessionStorage.setItem(QR_SESSION_KEY(nextQr.txid), JSON.stringify(nextQr));
      } catch {
        // Sem armazenamento: o QR não é restaurado no retorno da cortesia.
      }
      // Ordem dele (06/12): a cortesia libera JÁ ao gerar o código — a
      // internet de 3 minutos abre na hora para pagar no app do banco.
      // Se falhar, o QR continua valendo e o copiar tenta de novo.
      await requestGrace(nextQr.txid, "generate");
    } finally {
      setCreating(false);
    }
  }

  async function copyPixCode() {
    if (!qr) return;
    // Copiar primeiro e independente da cortesia: no Android (tela
    // cativa) o botão ficava morto enquanto a cortesia liberava.
    const ok = await copyText(qr.pixPayload);
    if (ok) {
      setCopiedPix(true);
      setShowManualPix(false);
      toast.success("Código PIX copiado!");
    } else {
      // Clipboard pode falhar na webview cativa: mostra o código
      // selecionável para copiar na mão.
      setShowManualPix(true);
      toast.error("Não consegui copiar — toque no código abaixo e copie manualmente.");
    }
    // A cortesia já libera ao gerar o código; o copiar é a tentativa de
    // novo (retoma o grant ativo no servidor e reabre o login da RB).
    // Em paralelo, sem bloquear o feedback da cópia.
    if (!mac) return;
    void requestGrace(qr.txid, "copy");
  }

  async function verifyNow() {
    const txid = qr?.txid ?? waitingTxid;
    if (!txid || verifying) return;
    setVerifying(true);
    try {
      await refreshStatus(txid, true);
    } finally {
      setVerifying(false);
    }
  }

  /**
   * Fase 2 (auditoria M14) — "Mostrar meu QR novamente": a tela de
   * aguardo sem QR rebusca o payload pelo txid no servidor. O servidor
   * só devolve o QR com o handoff válido do aparelho (o mesmo vínculo do
   * código de resgate) — sem handoff fresco, a saída é reconectar.
   */
  async function showQrAgain() {
    const txid = waitingTxid;
    if (!txid || showingQr) return;
    setShowingQr(true);
    try {
      const res = await getJson(
        `/api/pix-pass/status?txid=${encodeURIComponent(txid)}&force=1${handoffId ? `&handoff=${encodeURIComponent(handoffId)}` : ""}`,
      );
      if (!res.ok) {
        toast.error(res.error ?? "Sistema indisponível no momento. Tente de novo em instantes.");
        return;
      }
      const data = res.data as PixStatusData;
      if (data.status === "paid") {
        setSuccess({
          txid,
          planName: data.planName,
          expiresAt: data.expiresAt,
          passSecondsLeft: data.passSecondsLeft,
          rescueCode: data.rescueCode,
        });
        setView("success");
        setChainIn(SUCCESS_CHAIN_COUNTDOWN_SECONDS);
        return;
      }
      if (data.status === "expired" || data.status === "refunded") {
        toast.error(
          data.status === "expired"
            ? "Este código expirou — gere um novo."
            : "Este pagamento foi estornado. Gere um novo código se quiser comprar de novo.",
        );
        setQr(null);
        setGrace(null);
        setGraceDenied(false);
        setWaitingQrSecondsLeft(null);
        setView("plans");
        return;
      }
      if (!data.pixPayload) {
        toast.error("Sua sessão do portal expirou — desligue e ligue o Wi-Fi e abra o portal de novo.");
        return;
      }
      const restored: QrState = {
        txid,
        pixPayload: data.pixPayload,
        pixQrImage: data.pixQrImage ?? null,
        qrExpiresAt: data.qrExpiresAt ?? new Date().toISOString(),
        planName: data.planName ?? "",
        amountCents: data.amountCents ?? 0,
      };
      setQr(restored);
      setView("qr");
      try {
        window.sessionStorage.setItem(QR_SESSION_KEY(txid), JSON.stringify(restored));
      } catch {
        // Sem armazenamento: o QR não é restaurado no retorno da cortesia.
      }
    } finally {
      setShowingQr(false);
    }
  }

  async function redeem() {
    if (!mac) {
      toast.error("Para recuperar o acesso, conecte-se ao Wi-Fi do local e abra o portal novamente.");
      return;
    }
    const code = redeemCode.trim();
    if (code.replace(/[^A-Za-z0-9]/g, "").length !== 8) {
      toast.error("Código inválido. São 8 letras e números — confira e tente de novo.");
      return;
    }
    setRedeeming(true);
    try {
      const res = await postJson("/api/pix-pass/redeem", {
        branchId: paid.branchId,
        code,
        macAddress: mac,
        ...(handoffId ? { handoff: handoffId } : {}),
      });
      if (!res.ok) {
        toast.error(res.error ?? "Não consegui recuperar o acesso. Tente de novo.");
        return;
      }
      if (!res.data.loginUrl || !res.data.username || !res.data.password) {
        toast.success("Acesso transferido para este aparelho! Reconecte ao Wi-Fi.");
        setView("plans");
        return;
      }
      const loginUrl = buildRouterLoginUrl(res.data.loginUrl, {
        username: res.data.username,
        password: res.data.password,
        destination,
      });
      if (!loginUrl) {
        toast.success("Acesso transferido para este aparelho! Reconecte ao Wi-Fi.");
        setView("plans");
        return;
      }
      window.location.replace(loginUrl);
    } finally {
      setRedeeming(false);
    }
  }

  const identity = (
    <div className="flex flex-col items-center gap-3 text-center">
      {portal.logoUrl ? (
        <img
          src={portal.logoUrl}
          alt={`Logo ${portal.companyName}`}
          className="h-auto max-h-[72px] w-auto max-w-[210px] object-contain"
        />
      ) : (
        <span
          className="font-display text-3xl font-black tracking-tight"
          style={{ color: "var(--portal-accent-on)" }}
        >
          {(portal.companyName || portal.name).charAt(0)}
        </span>
      )}
      <div className="space-y-1">
        <h1 className={`text-[color:var(--portal-text)] ${theme.typography.titleClass}`}>
          {portal.companyName || portal.name}
        </h1>
        <p className={`text-[color:var(--portal-muted)] ${theme.typography.subtitleClass}`}>
          {portal.location || "Unidade Manos Tech"}
        </p>
      </div>
    </div>
  );

  const footer = (
    <div className="flex flex-col items-center space-y-1 pb-8 text-center opacity-60">
      <p className="flex items-center gap-1.5 text-[9px] font-medium uppercase tracking-widest text-[color:var(--portal-faint)]">
        <ShieldCheck className="size-3" style={{ color: "var(--portal-accent-on)" }} />
        Wi-Fi por ManosTech System
      </p>
      {portal.resellerBrandName ? (
        <p className="text-[10px] text-[color:var(--portal-faint)]">
          Fornecido por <span className="font-semibold">{portal.resellerBrandName}</span>
        </p>
      ) : (
        <p className="text-[10px] text-[color:var(--portal-faint)]">
          Tecnologia <span className="font-semibold">Manos Tech</span>
        </p>
      )}
    </div>
  );

  const noMacBanner = !mac ? (
    <div className="rounded-xl border border-amber-400/40 bg-amber-400/10 p-3.5 text-sm text-[color:var(--portal-text)]">
      Para comprar, conecte-se ao Wi-Fi do local e abra o portal novamente — sem identificar o
      aparelho não dá para liberar o acesso.
    </div>
  ) : null;

  return (
    <div
      className={`relative flex min-h-[100svh] flex-col items-center overflow-x-clip text-foreground antialiased ${theme.typography.fontClass} ${theme.typography.shellPadClass} ${theme.typography.shellAlignClass} ${theme.rootClass}`}
      style={theme.rootStyle}
    >
      <div className="relative w-full max-w-[460px] animate-in fade-in slide-in-from-bottom-4 duration-1000">
        <div className="space-y-5">
          {identity}

          {view === "plans" && (
            <Card className={`overflow-hidden ${theme.cardClass}`} style={theme.cardStyle}>
              <CardContent className="space-y-5 p-6 text-center">
                <div className="space-y-1">
                  <h2 className="font-display text-xl font-bold text-[color:var(--portal-text)]">
                    Wi-Fi pago
                  </h2>
                  <p className="text-sm text-[color:var(--portal-muted)]">
                    Escolha um plano e pague com PIX. Sem cadastro, sem aplicativo.
                  </p>
                  <p className="text-sm text-[color:var(--portal-muted)]">
                    Ao gerar o código PIX, liberamos 3 minutos de internet para você pagar no
                    app do banco.
                  </p>
                  {/* Só no automático a cobrança é só fora do horário de
                      funcionamento — no manual (pago 24h) a frase mentiria. */}
                  {paid.paidSource === "auto" ? (
                    <p className="text-sm text-[color:var(--portal-muted)]">
                      Wi-Fi grátis em horário de funcionamento.
                    </p>
                  ) : null}
                  {/* Item 13/M17 — faltando menos de 30 min para o grátis,
                      avisar: comprar agora é pagar por tempo que seria grátis. */}
                  {paid.paidSource === "auto" &&
                  minutesToFree !== null &&
                  minutesToFree <= 30 &&
                  paid.nextFreeLabel ? (
                    <p className="text-sm font-medium text-amber-600">
                      Wi-Fi grátis a partir das {paid.nextFreeLabel} — vale a pena esperar?
                    </p>
                  ) : null}
                </div>

                {noMacBanner}

                {paid.salesPaused ? (
                  <div className="space-y-2 rounded-2xl border border-[color:var(--portal-border)] bg-[color:var(--portal-surface-alt)] p-5">
                    <p className="font-semibold text-[color:var(--portal-text)]">
                      Vendas pausadas no momento
                    </p>
                    <p className="text-sm text-[color:var(--portal-muted)]">
                      Esta unidade não tem planos à venda agora. Fale com a equipe do local.
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="space-y-2 text-left">
                      {paid.plans.map((plan) => {
                        const selected = selectedPlan?.id === plan.id;
                        return (
                          <button
                            key={plan.id}
                            type="button"
                            onClick={() => setSelectedPlan(plan)}
                            aria-pressed={selected}
                            className={`flex w-full items-center justify-between gap-3 rounded-2xl border p-4 text-left transition ${
                              selected
                                ? "border-[color:var(--portal-accent-on)] ring-1 ring-[color:var(--portal-accent-on)]"
                                : "border-[color:var(--portal-border)] bg-[color:var(--portal-surface-alt)]"
                            }`}
                          >
                            <span>
                              <span className="block font-display text-base font-bold text-[color:var(--portal-text)]">
                                {plan.name}
                              </span>
                              <span className="block text-xs text-[color:var(--portal-muted)]">
                                {formatPaidPlanDuration(plan.durationMinutes)} ·{" "}
                                {formatPaidPlanSpeed(plan.downloadKbps, plan.uploadKbps)}
                              </span>
                            </span>
                            <span className="shrink-0 font-display text-lg font-black text-[color:var(--portal-text)]">
                              {formatPaidPlanPrice(plan.amountCents)}
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    {selectedPlan && (
                      <div className="space-y-3 text-left">
                        <details open className="rounded-2xl border border-[color:var(--portal-border)] bg-[color:var(--portal-surface-alt)] p-4">
                          <summary className="cursor-pointer text-sm font-semibold text-[color:var(--portal-text)]">
                            Antes de gerar o PIX — o que guardamos
                          </summary>
                          <p className="pt-2 text-xs leading-relaxed text-[color:var(--portal-muted)]">
                            {LGPD_NOTICE}
                          </p>
                        </details>
                        <Button
                          type="button"
                          className={`h-12 w-full ${theme.buttonSizeClass} ${theme.buttonClass}`}
                          style={theme.buttonStyle}
                          disabled={creating || !mac}
                          onClick={() => void createCharge(selectedPlan)}
                        >
                          {creating ? (
                            <span className="flex items-center gap-2">
                              <Loader2 className="size-5 animate-spin" />
                              Gerando o PIX...
                            </span>
                          ) : (
                            <span className="flex items-center gap-2">
                              <QrCode className="size-5" />
                              Gerar código PIX — {formatPaidPlanPrice(selectedPlan.amountCents)}
                            </span>
                          )}
                        </Button>
                      </div>
                    )}
                  </>
                )}

                <button
                  type="button"
                  onClick={() => setView("redeem")}
                  className="text-xs font-medium text-[color:var(--portal-muted)] underline underline-offset-2"
                >
                  Já paguei e mudei de aparelho? Recuperar acesso
                </button>
              </CardContent>
            </Card>
          )}

          {(view === "qr" || view === "waiting") && qr && (
            <Card className={`overflow-hidden ${theme.cardClass}`} style={theme.cardStyle}>
              <CardContent className="space-y-5 p-6 text-center">
                <div className="space-y-1">
                  <h2 className="font-display text-xl font-bold text-[color:var(--portal-text)]">
                    Pague com PIX
                  </h2>
                  <p className="text-sm text-[color:var(--portal-muted)]">
                    {qr.planName} · {formatPaidPlanPrice(qr.amountCents)} ·{" "}
                    {qrSecondsLeft > 0
                      ? `expira em ${formatSecondsLeft(qrSecondsLeft)}`
                      : "aguardando confirmação — pode levar alguns minutos, não gere outro código"}
                  </p>
                </div>

                {qrImageSrc(qr.pixQrImage) ? (
                  <img
                    src={qrImageSrc(qr.pixQrImage) as string}
                    alt="QR Code PIX"
                    className="mx-auto size-56 rounded-2xl bg-white p-3"
                  />
                ) : (
                  <div className="mx-auto flex size-56 flex-col items-center justify-center gap-2 rounded-2xl bg-white p-4 text-slate-900">
                    <QrCode className="size-8" />
                    <p className="break-all font-mono text-[11px] leading-relaxed">{qr.pixPayload}</p>
                  </div>
                )}

                <div className="space-y-2">
                  {/* Sempre clicável: copiar não depende da cortesia.
                      Antes, disabled={grantingGrace} matava o botão no
                      Android enquanto a cortesia liberava/travava. */}
                  <Button
                    type="button"
                    className={`h-12 w-full ${theme.buttonSizeClass} ${theme.buttonClass}`}
                    style={theme.buttonStyle}
                    onClick={() => void copyPixCode()}
                  >
                    <span className="flex items-center gap-2">
                      <Copy className="size-5" />
                      {copiedPix ? "Copiado! Toque de novo para pagar" : "Copiar código PIX"}
                    </span>
                  </Button>
                  {grantingGrace ? (
                    <p className="flex items-center justify-center gap-2 text-xs text-[color:var(--portal-muted)]">
                      <Loader2 className="size-4 animate-spin" />
                      Liberando a cortesia...
                    </p>
                  ) : null}
                  {showManualPix ? (
                    <textarea
                      readOnly
                      value={qr.pixPayload}
                      rows={3}
                      aria-label="Código PIX para copiar manualmente"
                      className="w-full select-all break-all rounded-xl border border-[color:var(--portal-border)] bg-white p-3 font-mono text-[11px] leading-relaxed text-slate-900"
                      onFocus={(e) => e.currentTarget.select()}
                      onClick={(e) => e.currentTarget.select()}
                    />
                  ) : null}
                  {/* Fase 2 (auditoria A7): o texto da cortesia é condicional
                      ao estado real — afirmar "já está liberada" com a
                      cortesia negada fez o cliente tentar o banco sem
                      internet. */}
                  <p className="text-xs leading-relaxed text-[color:var(--portal-muted)]">
                    {grace?.active
                      ? "A internet de 3 minutos já está liberada para você pagar no app do banco — depois o QR continua valendo até expirar."
                      : graceDenied
                        ? "Sem internet liberada — pague pelo 4G ou com outro celular. O código PIX continua valendo."
                        : "Copie o código PIX e pague no app do banco."}
                  </p>
                  <div className="space-y-1 text-left text-xs leading-relaxed text-[color:var(--portal-muted)]">
                    <p>
                      <span className="font-semibold text-[color:var(--portal-text)]">1.</span>{" "}
                      {grace?.active
                        ? "Você já está com internet liberada — pague no app do banco com o código copiado."
                        : graceDenied
                          ? "Sem internet liberada — pague pelo 4G ou com outro celular."
                          : "Copie o código PIX e pague no app do banco."}
                    </p>
                    <p>
                      <span className="font-semibold text-[color:var(--portal-text)]">2.</span>{" "}
                      Depois de pagar, volte aqui: liberamos sozinho em alguns segundos. Se
                      demorar, toque em &ldquo;Já paguei, verificar agora&rdquo;.
                    </p>
                    <p>
                      <span className="font-semibold text-[color:var(--portal-text)]">3.</span>{" "}
                      Quando o tempo acabar, o Wi-Fi desliga sozinho — conecte de novo e compre
                      mais tempo.
                    </p>
                  </div>
                  {grace?.active && (
                    <p className="flex items-center justify-center gap-1.5 text-xs font-semibold text-[color:var(--portal-text)]">
                      <Clock3 className="size-3.5" />
                      Cortesia ativa — {formatSecondsLeft(graceSecondsLeft)} de internet para pagar
                    </p>
                  )}
                </div>

                <div className="space-y-2 border-t border-[color:var(--portal-border)] pt-4">
                  {/* Fase 2 (auditoria A9): o polling falhou 2x seguidas por
                      falta de rede — a cortesia pode ter caído no meio do
                      pagamento e o cliente fica olhando o spinner sem saber. */}
                  {offlinePolls >= 2 && (
                    <div className="rounded-xl border border-amber-400/40 bg-amber-400/10 p-3.5 text-sm text-[color:var(--portal-text)]">
                      Parece que a internet caiu — reconecte ao Wi-Fi. Se você já pagou, seu
                      tempo aparece sozinho aqui quando voltar.
                    </div>
                  )}
                  <p className="flex items-center justify-center gap-2 text-sm text-[color:var(--portal-muted)]">
                    <Loader2 className="size-4 animate-spin" />
                    Aguardando o pagamento...
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    className="h-11 w-full gap-2 border-[color:var(--portal-border)] bg-transparent text-[color:var(--portal-text)]"
                    disabled={verifying}
                    onClick={() => void verifyNow()}
                  >
                    <RefreshCw className="size-4" />
                    {verifying ? "Verificando..." : "Já paguei, verificar agora"}
                  </Button>
                  <button
                    type="button"
                    onClick={() => {
                      try {
                        if (qr) window.sessionStorage.removeItem(GRACE_SESSION_KEY(qr.txid));
                      } catch {
                        // Sem armazenamento: nada para limpar.
                      }
                      setQr(null);
                      setGrace(null);
                      setGraceDenied(false);
                      setView("plans");
                    }}
                    className="text-xs font-medium text-[color:var(--portal-muted)] underline underline-offset-2"
                  >
                    Escolher outro plano
                  </button>
                </div>
              </CardContent>
            </Card>
          )}

          {view === "waiting" && !qr && waitingTxid && (
            <Card className={`overflow-hidden ${theme.cardClass}`} style={theme.cardStyle}>
              <CardContent className="space-y-5 p-6 text-center">
                <div className="space-y-1">
                  <h2 className="font-display text-xl font-bold text-[color:var(--portal-text)]">
                    Pague no app do banco
                  </h2>
                  {/* Fase 2 (auditoria M14): a tela sem QR afirmava que o
                      código "já está na área de transferência" — no caminho
                      do "Gerar" o cliente nunca copiou nada, e sem o QR
                      restaurado ele ficava sem saída. */}
                  <p className="text-sm text-[color:var(--portal-muted)]">
                    O código não apareceu para você? Mostre o QR de novo abaixo — é o mesmo
                    código, sem pagar de novo. Depois de pagar, volte aqui: liberamos sozinho
                    em alguns segundos — se demorar, toque em &ldquo;Já paguei, verificar
                    agora&rdquo;.
                    {waitingQrSecondsLeft !== null
                      ? waitingQrSecondsLeft > 0
                        ? ` — o código expira em ${formatSecondsLeft(waitingQrSecondsLeft)}`
                        : " — aguardando confirmação — pode levar alguns minutos, não gere outro código"
                      : ""}
                    .
                  </p>
                </div>
                {offlinePolls >= 2 && (
                  <div className="rounded-xl border border-amber-400/40 bg-amber-400/10 p-3.5 text-sm text-[color:var(--portal-text)]">
                    Parece que a internet caiu — reconecte ao Wi-Fi. Se você já pagou, seu
                    tempo aparece sozinho aqui quando voltar.
                  </div>
                )}
                <p className="flex items-center justify-center gap-2 text-sm text-[color:var(--portal-muted)]">
                  <Loader2 className="size-4 animate-spin" />
                  Aguardando o pagamento...
                </p>
                <Button
                  type="button"
                  variant="outline"
                  className="h-11 w-full gap-2 border-[color:var(--portal-border)] bg-transparent text-[color:var(--portal-text)]"
                  disabled={showingQr}
                  onClick={() => void showQrAgain()}
                >
                  <QrCode className="size-4" />
                  {showingQr ? "Buscando o QR..." : "Mostrar meu QR novamente"}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="h-11 w-full gap-2 border-[color:var(--portal-border)] bg-transparent text-[color:var(--portal-text)]"
                  disabled={verifying}
                  onClick={() => void verifyNow()}
                >
                  <RefreshCw className="size-4" />
                  {verifying ? "Verificando..." : "Já paguei, verificar agora"}
                </Button>
                <button
                  type="button"
                  onClick={() => {
                    try {
                      if (waitingTxid) window.sessionStorage.removeItem(GRACE_SESSION_KEY(waitingTxid));
                    } catch {
                      // Sem armazenamento: nada para limpar.
                    }
                    setWaitingTxid(null);
                    setWaitingQrSecondsLeft(null);
                    setGraceDenied(false);
                    setView("plans");
                  }}
                  className="text-xs font-medium text-[color:var(--portal-muted)] underline underline-offset-2"
                >
                  Escolher outro plano
                </button>
              </CardContent>
            </Card>
          )}

          {/* PR 1 — "Pagamento confirmado — liberando": a troca para a
              velocidade cheia é visível antes da navegação para a RB. */}
          {view === "success" && releasing && (
            <Card className={`overflow-hidden ${theme.cardClass}`} style={theme.cardStyle}>
              <CardContent className="space-y-6 p-8 text-center">
                <div className="mx-auto flex size-20 items-center justify-center rounded-full bg-primary/10 ring-1 ring-primary/20">
                  <Loader2 className="size-10 animate-spin text-primary" />
                </div>
                <div className="space-y-2">
                  <h2 className="font-display text-2xl font-bold text-[color:var(--portal-text)]">
                    Pagamento confirmado — liberando
                  </h2>
                  <p className="text-sm text-[color:var(--portal-muted)]">
                    Trocando sua conexão para a velocidade cheia. Só um instante…
                  </p>
                </div>
              </CardContent>
            </Card>
          )}

          {view === "success" && success && !releasing && (
            <Card className={`overflow-hidden ${theme.cardClass}`} style={theme.cardStyle}>
              <CardContent className="space-y-6 p-8 text-center">
                <div className="mx-auto flex size-20 items-center justify-center rounded-full bg-primary/10 ring-1 ring-primary/20">
                  <CheckCircle2 className="size-10 text-primary" />
                </div>
                <div className="space-y-2">
                  <h2 className="font-display text-2xl font-bold text-[color:var(--portal-text)]">
                    Pagamento confirmado!
                  </h2>
                  <p className="text-sm text-[color:var(--portal-muted)]">
                    {success.planName ? `${success.planName} · ` : ""}tempo restante:{" "}
                    <strong className="text-[color:var(--portal-text)]">
                      {formatSecondsLeft(successSecondsLeft)}
                    </strong>
                  </p>
                  {/* Item 13/M16 — o relógio corre desde o pagamento, não do
                      primeiro uso: dizer isso de cara, sem surpresa depois. */}
                  <p className="text-xs text-[color:var(--portal-muted)]">
                    O tempo começou a contar no momento do pagamento.
                  </p>
                </div>

                {success.rescueCode && (
                  <div className="space-y-2 rounded-2xl border border-[color:var(--portal-border)] bg-[color:var(--portal-surface-alt)] p-5">
                    <p className="flex items-center justify-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[color:var(--portal-muted)]">
                      <KeyRound className="size-3.5" />
                      Seu código de resgate — guarde!
                    </p>
                    <p className="font-mono text-2xl font-black tracking-widest text-[color:var(--portal-text)]">
                      {formatRescueCode(success.rescueCode)}
                    </p>
                    <p className="text-xs leading-relaxed text-[color:var(--portal-muted)]">
                      Se o celular trocar de rede ou você mudar de aparelho, use este código em
                      “Recuperar acesso” para transferir o tempo sem pagar de novo.
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      className="h-11 w-full gap-2 border-[color:var(--portal-border)] bg-transparent text-[color:var(--portal-text)]"
                      onClick={async () => {
                        // Copiar o código não cancela a troca automática:
                        // reinicia a contagem (o código continua visível
                        // depois, na tela de já-pago).
                        setChainIn(SUCCESS_CHAIN_COUNTDOWN_SECONDS);
                        const ok = await copyText(formatRescueCode(success.rescueCode as string));
                        toast[ok ? "success" : "error"](
                          ok ? "Código copiado!" : "Não consegui copiar — anote o código.",
                        );
                      }}
                    >
                      <Copy className="size-4" />
                      Copiar código de resgate
                    </Button>
                  </div>
                )}

                {/* Item 13/M18 — referência da compra para o suporte: se o
                    aparelho trocar o MAC e o código se perder, o txid é o
                    que o suporte usa para achar o passe. Tocar copia. */}
                <p className="text-xs leading-relaxed text-[color:var(--portal-muted)]">
                  Referência para o suporte:{" "}
                  <button
                    type="button"
                    onClick={async () => {
                      const ok = await copyText(success.txid);
                      toast[ok ? "success" : "error"](
                        ok ? "Referência copiada!" : "Não consegui copiar — anote a referência.",
                      );
                    }}
                    className="font-mono break-all underline underline-offset-2"
                    title="Copiar referência"
                  >
                    {success.txid}
                  </button>
                </p>

                <div className="space-y-2">
                  <Button
                    type="button"
                    className={`h-12 w-full ${theme.buttonSizeClass} ${theme.buttonClass}`}
                    style={theme.buttonStyle}
                    onClick={() => {
                      setChainIn(null);
                      switchToFullSpeed();
                    }}
                  >
                    <span className="flex items-center gap-2">
                      <Wifi className="size-5" />
                      {chainIn !== null
                        ? `Conectar com velocidade cheia (${chainIn}s)`
                        : "Conectar com velocidade cheia"}
                    </span>
                  </Button>
                  <p className="text-xs leading-relaxed text-[color:var(--portal-muted)]">
                    A conexão troca sozinha para a velocidade cheia. Se nada acontecer, desligue
                    e ligue o Wi-Fi do aparelho.
                  </p>
                </div>

                {!portal.resellerBrandName && (
                  <Button asChild variant="outline" className="h-11 w-full gap-2 border-[color:var(--portal-border)] bg-transparent text-[color:var(--portal-text)]">
                    <a href="/">Conhecer a ManosTech</a>
                  </Button>
                )}
              </CardContent>
            </Card>
          )}

          {view === "alreadyPaid" && paid.activePaidPass && (
            <Card className={`overflow-hidden ${theme.cardClass}`} style={theme.cardStyle}>
              <CardContent className="space-y-6 p-8 text-center">
                <div className="mx-auto flex size-20 items-center justify-center rounded-full bg-primary/10 ring-1 ring-primary/20">
                  <CheckCircle2 className="size-10 text-primary" />
                </div>
                <div className="space-y-2">
                  <h2 className="font-display text-2xl font-bold text-[color:var(--portal-text)]">
                    Você já tem Wi-Fi pago
                  </h2>
                  <p className="text-sm text-[color:var(--portal-muted)]">
                    {paid.activePaidPass.planName ? `${paid.activePaidPass.planName} · ` : ""}
                    tempo restante:{" "}
                    <strong className="text-[color:var(--portal-text)]">
                      {formatSecondsLeft(alreadyPaidSecondsLeft)}
                    </strong>
                  </p>
                  {/* Item 13/B10 — o tempo acaba sem aviso: avisar nos
                      últimos 5 min, com o botão de comprar mais tempo logo
                      abaixo. */}
                  {alreadyPaidSecondsLeft > 0 && alreadyPaidSecondsLeft <= 300 ? (
                    <p className="text-sm font-medium text-amber-600">
                      Seu tempo acaba em 5 minutos — compre mais tempo antes de cair.
                    </p>
                  ) : null}
                </div>

                {paid.activePaidPass.rescueCode && (
                  <div className="space-y-2 rounded-2xl border border-[color:var(--portal-border)] bg-[color:var(--portal-surface-alt)] p-5">
                    <p className="flex items-center justify-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[color:var(--portal-muted)]">
                      <KeyRound className="size-3.5" />
                      Seu código de resgate
                    </p>
                    <p className="font-mono text-2xl font-black tracking-widest text-[color:var(--portal-text)]">
                      {formatRescueCode(paid.activePaidPass.rescueCode)}
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      className="h-11 w-full gap-2 border-[color:var(--portal-border)] bg-transparent text-[color:var(--portal-text)]"
                      onClick={async () => {
                        const ok = await copyText(formatRescueCode(paid.activePaidPass?.rescueCode ?? ""));
                        toast[ok ? "success" : "error"](
                          ok ? "Código copiado!" : "Não consegui copiar — anote o código.",
                        );
                      }}
                    >
                      <Copy className="size-4" />
                      Copiar código de resgate
                    </Button>
                  </div>
                )}

                {/* Item 13/M18 — referência da compra para o suporte. */}
                <p className="text-xs leading-relaxed text-[color:var(--portal-muted)]">
                  Referência para o suporte:{" "}
                  <button
                    type="button"
                    onClick={async () => {
                      const ok = await copyText(paid.activePaidPass?.txid ?? "");
                      toast[ok ? "success" : "error"](
                        ok ? "Referência copiada!" : "Não consegui copiar — anote a referência.",
                      );
                    }}
                    className="font-mono break-all underline underline-offset-2"
                    title="Copiar referência"
                  >
                    {paid.activePaidPass.txid}
                  </button>
                </p>

                {alreadyPaidError && (
                  <p className="rounded-xl border border-amber-400/40 bg-amber-400/10 p-3.5 text-sm font-medium text-[color:var(--portal-text)]">
                    {alreadyPaidError}
                  </p>
                )}

                <div className="space-y-2">
                  <Button
                    type="button"
                    className={`h-12 w-full ${theme.buttonSizeClass} ${theme.buttonClass}`}
                    style={theme.buttonStyle}
                    disabled={connecting}
                    onClick={() => {
                      if (paid.activePaidPass) void connectPaid(paid.activePaidPass.txid, "logout");
                    }}
                  >
                    {connecting ? (
                      <span className="flex items-center gap-2">
                        <Loader2 className="size-5 animate-spin" />
                        Conectando...
                      </span>
                    ) : (
                      <span className="flex items-center gap-2">
                        <Wifi className="size-5" />
                        Conectar
                      </span>
                    )}
                  </Button>
                  <button
                    type="button"
                    onClick={() => setView("plans")}
                    className="text-xs font-medium text-[color:var(--portal-muted)] underline underline-offset-2"
                  >
                    Comprar mais tempo
                  </button>
                </div>
              </CardContent>
            </Card>
          )}

          {view === "redeem" && (
            <Card className={`overflow-hidden ${theme.cardClass}`} style={theme.cardStyle}>
              <CardContent className="space-y-5 p-6 text-center">
                <div className="space-y-1">
                  <h2 className="font-display text-xl font-bold text-[color:var(--portal-text)]">
                    Recuperar acesso
                  </h2>
                  <p className="text-sm text-[color:var(--portal-muted)]">
                    Digite o código de resgate de 8 letras e números que apareceu na tela de
                    confirmação do pagamento. O acesso passa para este aparelho.
                  </p>
                </div>
                {noMacBanner}
                <div className="space-y-1.5 text-left">
                  <Label htmlFor="rescueCode" className="ml-1 text-[color:var(--portal-text)]">
                    Código de resgate
                  </Label>
                  <Input
                    id="rescueCode"
                    value={redeemCode}
                    onChange={(e) => setRedeemCode(e.target.value.toUpperCase().slice(0, 9))}
                    placeholder="K7M9-P2X4"
                    autoComplete="off"
                    autoCapitalize="characters"
                    className="text-center font-mono text-lg tracking-[0.2em]"
                    style={theme.inputStyle}
                  />
                </div>
                <Button
                  type="button"
                  className={`h-12 w-full ${theme.buttonSizeClass} ${theme.buttonClass}`}
                  style={theme.buttonStyle}
                  disabled={redeeming || !mac}
                  onClick={() => void redeem()}
                >
                  {redeeming ? (
                    <span className="flex items-center gap-2">
                      <Loader2 className="size-5 animate-spin" />
                      Recuperando...
                    </span>
                  ) : (
                    "Recuperar meu acesso"
                  )}
                </Button>
                <button
                  type="button"
                  onClick={() => setView(paid.activePaidPass ? "alreadyPaid" : "plans")}
                  className="text-xs font-medium text-[color:var(--portal-muted)] underline underline-offset-2"
                >
                  Voltar
                </button>
              </CardContent>
            </Card>
          )}

          {footer}
        </div>
      </div>
    </div>
  );
}
