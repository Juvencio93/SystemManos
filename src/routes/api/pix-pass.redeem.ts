import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { getPixClientIp, PIX_PASS_LEIGO_ERRORS } from "@/lib/pix-pass.server";
import { PIX_GRANT_LEIGO_ERRORS, redeemPixPass } from "@/lib/pix-grant.server";

const redeemBodySchema = z.object({
  branchId: z.string().uuid(),
  code: z.string().min(1).max(20),
  macAddress: z.string().min(1),
  handoff: z.string().min(1).max(200).optional(),
});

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
 * POST /api/pix-pass/redeem — resgate por código de 8 caracteres Base32
 * (ARQUITETURA.md §5.1 e §14 trava 3). Transfere o passe pago para o MAC
 * atual e revoga imediatamente os grants do MAC antigo.
 *
 * A busca é SEMPRE filtrada por branch_id + status paid + não expirado.
 * Rate-limit: 5 tentativas/10 min por MAC e máx. 30 falhas/10 min por
 * IP na filial — acima disso, o resgate daquele IP é bloqueado por 15
 * min (Fase 3, item 15 — M3; antes travava a filial inteira).
 *
 * Corpo: { branchId, code, macAddress, handoff? }. Sem handoff (fora do
 * portal cativo), a transferência já vale e o visitante reconecta ao
 * Wi-Fi; com handoff, a resposta já traz as credenciais de login.
 * Erros sempre em linguagem leiga — e a resposta de "não encontrado" é
 * a mesma para código inexistente e código de outra filial (sem oráculo).
 */
export const Route = createFileRoute("/api/pix-pass/redeem")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        try {
          const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
          const admin = supabaseAdmin as any;

          let rawBody: unknown;
          try {
            rawBody = await request.json();
          } catch {
            return jsonError(PIX_PASS_LEIGO_ERRORS.invalidData, 400);
          }
          const parsed = redeemBodySchema.safeParse(rawBody);
          if (!parsed.success) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.invalidData, 400);
          }

          const outcome = await redeemPixPass(admin, {
            branchId: parsed.data.branchId,
            code: parsed.data.code,
            macAddress: parsed.data.macAddress,
            handoffId: parsed.data.handoff ?? null,
            clientIp: getPixClientIp(request),
          });

          if (outcome.outcome === "denied") {
            const status =
              outcome.reason === "not_found"
                ? 404
                : outcome.reason === "branch_blocked" || outcome.reason === "too_many_attempts"
                  ? 429
                  : outcome.reason === "transfer_failed" || outcome.reason === "grant_failed"
                    ? 503
                    : 400;
            const retryAfter =
              outcome.reason === "branch_blocked"
                ? { "Retry-After": "900" }
                : outcome.reason === "too_many_attempts"
                  ? { "Retry-After": "60" }
                  : undefined;
            return jsonError(outcome.message, status, retryAfter);
          }

          return jsonOk({
            loginUrl: outcome.login?.loginUrl ?? null,
            username: outcome.login?.username ?? null,
            password: outcome.login?.password ?? null,
            destination: outcome.login?.destination ?? null,
            passSecondsLeft: outcome.passSecondsLeft,
            expiresAt: outcome.expiresAt,
            planName: outcome.planName,
          });
        } catch (error) {
          console.error("[pix-pass/redeem] critical error:", error);
          return jsonError(PIX_GRANT_LEIGO_ERRORS.unavailable, 500);
        }
      },
    },
  },
});
