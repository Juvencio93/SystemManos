import { createFileRoute } from "@tanstack/react-router";

import {
  consumePixRateLimit,
  expirePixPassIfQrElapsed,
  findPixPassByTxid,
  isValidPixTxid,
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
 * `force=1` pula a espera de 10 s — é o botão "Já paguei, verificar agora"
 * (o claim de 8 s continua valendo, para não queimar o PSP).
 * QR expirado vira `expired` na consulta (expiração preguiçosa).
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

          pass = await expirePixPassIfQrElapsed(admin, pass);

          if (pass.status === "pending" && pass.psp_payment_id) {
            const ageSeconds = (Date.now() - Date.parse(pass.created_at)) / 1000;
            const force = url.searchParams.get("force") === "1";
            if (force || ageSeconds >= PIX_PASS_POLL_MIN_AGE_SECONDS) {
              const outcome = await verifyAndSettlePixPass(admin, pass);
              if (outcome.outcome === "applied" || outcome.outcome === "duplicate") {
                // Recarrega para devolver o estado fresco (tempo restante,
                // código de resgate) — a baixa pode ter vindo do polling
                // concorrente, não desta chamada.
                const fresh = await findPixPassByTxid(admin, txid);
                if (fresh) pass = fresh;
              }
            }
          }

          return jsonOk(toPublicPixPassStatus(pass));
        } catch (error) {
          console.error("[pix-pass/status] critical error:", error);
          return jsonError(PIX_PASS_LEIGO_ERRORS.unavailable, 500);
        }
      },
    },
  },
});
