import { createFileRoute } from "@tanstack/react-router";

import { loadPixHandoff } from "@/lib/pix-grant.server";
import {
  consumePixRateLimit,
  expirePixPassIfQrElapsed,
  findPixPassByTxid,
  isValidPixTxid,
  normalizePixMac,
  pixStatusRateLimitBucket,
  toPublicPixPassStatus,
  verifyAndSettlePixPass,
  PIX_PASS_LEIGO_ERRORS,
  PIX_PASS_POLL_MIN_AGE_SECONDS,
  PIX_PASS_STATUS_LIMIT,
  PIX_PASS_STATUS_WINDOW_SECONDS,
} from "@/lib/pix-pass.server";

function jsonError(message: string, status: number, extraHeaders?: HeadersInit) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json", ...(extraHeaders ?? {}) },
  });
}

function jsonOk(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * GET /api/pix-pass/status?txid=… — polling do portal pago (§5.1).
 * O portal chama a cada 4 s. Rate limit: 1 req/2 s por txid (§8.6).
 *
 * Se o passe está `pending` e já se passaram 10 s sem webhook, consulta a
 * API do PSP com o claim atômico de 8 s e dá baixa idempotente (trava 2).
 * `force=1` pula a espera de 10 s E o rate limit — é o botão "Já paguei,
 * verificar agora" (o claim de 8 s continua valendo, para não queimar o PSP).
 *
 * A verificação roda ANTES da expiração preguiçosa do QR: um pagamento feito
 * dentro da janela do QR mas confirmado depois (o polling para quando o
 * cliente vai ao app do banco) tem que dar baixa — expirar primeiro mataria
 * uma venda paga. QR expirado e não pago vira `expired` na consulta.
 *
 * O código de resgate (Fase 1, A2) só volta quando o chamador provar
 * vínculo com o passe: handoff válido (`?handoff=`) cujo MAC bata com o
 * do passe. O txid sozinho não basta — ele está no QR/copia-e-cola e no
 * histórico do navegador. Sem handoff, o status volta normal, sem código.
 */
export const Route = createFileRoute("/api/pix-pass/status")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
          const admin = supabaseAdmin as any;

          const url = new URL(request.url);
          const txid = url.searchParams.get("txid") ?? "";
          if (!isValidPixTxid(txid)) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.passNotFound, 400);
          }

          // O rate limit do polling vale SEMPRE — force=1 ("Já paguei")
          // só pula a espera mínima de 10 s (Fase 3, item 14 — B1):
          // antes ele pulava o limite inteiro e o polling podia rodar
          // sem teto (o claim de 8 s continua protegendo o PSP).
          const force = url.searchParams.get("force") === "1";
          const allowed = await consumePixRateLimit(
            admin,
            pixStatusRateLimitBucket(txid),
            PIX_PASS_STATUS_LIMIT,
            PIX_PASS_STATUS_WINDOW_SECONDS,
          );
          if (!allowed) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.pollTooFast, 429, {
              "Retry-After": "2",
            });
          }

          let pass = await findPixPassByTxid(admin, txid);
          if (!pass) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.passNotFound, 404);
          }

          // Verificar ANTES de expirar: pagamento tardio (confirmado depois
          // da janela do QR) dá baixa; só expira o que continua não pago.
          if (pass.status === "pending" && pass.psp_payment_id) {
            const ageSeconds = (Date.now() - Date.parse(pass.created_at)) / 1000;
            if (force || ageSeconds >= PIX_PASS_POLL_MIN_AGE_SECONDS) {
              const outcome = await verifyAndSettlePixPass(admin, pass, { source: "polling" });
              if (outcome.outcome === "applied" || outcome.outcome === "duplicate") {
                // Recarrega para devolver o estado fresco (tempo restante,
                // código de resgate) — a baixa pode ter vindo do polling
                // concorrente, não desta chamada.
                const fresh = await findPixPassByTxid(admin, txid);
                if (fresh) pass = fresh;
              }
            }
          }

          pass = await expirePixPassIfQrElapsed(admin, pass);

          // Código de resgate só com vínculo: handoff válido cujo MAC é o
          // do passe (o handoff vem do portal cativo da RB; sem ele, o
          // chamador pode ser qualquer um com o txid).
          let includeRescueCode = false;
          let includePixPayload = false;
          const handoffParam = url.searchParams.get("handoff");
          if (handoffParam) {
            const handoff = await loadPixHandoff(admin, handoffParam);
            const handoffMac = normalizePixMac(handoff?.mac_address ?? undefined);
            const passMac = normalizePixMac(pass.mac_address ?? undefined);
            const linked = Boolean(handoffMac && passMac && handoffMac === passMac);
            // O código de resgate só existe depois de pago; o QR só faz
            // sentido enquanto pendente (Fase 2, M14: "Mostrar meu QR
            // novamente" da tela de aguardo).
            includeRescueCode = linked && pass.status === "paid";
            includePixPayload = linked && pass.status === "pending";
          }

          return jsonOk(
            toPublicPixPassStatus(pass, new Date(), { includeRescueCode, includePixPayload }),
          );
        } catch (error) {
          console.error("[pix-pass/status] critical error:", error);
          return jsonError(PIX_PASS_LEIGO_ERRORS.unavailable, 500);
        }
      },
    },
  },
});
