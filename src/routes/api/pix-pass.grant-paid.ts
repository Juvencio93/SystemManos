import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import {
  consumePixRateLimit,
  getPixClientIp,
  pixGrantRateLimitBucket,
  PIX_PASS_CREATE_LIMIT,
  PIX_PASS_CREATE_WINDOW_SECONDS,
  PIX_PASS_LEIGO_ERRORS,
} from "@/lib/pix-pass.server";
import { grantPixPaid, PIX_GRANT_LEIGO_ERRORS } from "@/lib/pix-grant.server";

const grantPaidBodySchema = z.object({
  txid: z.string().min(1).max(40),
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
 * POST /api/pix-pass/grant-paid — libera o passe pago (PR 3, §6.2 caso 3).
 * Emite o grant `pix_paid` (TTL de credencial de 10 min, reemitido a cada
 * login; a sessão é fatiada em 2 h pelo RADIUS) e devolve as credenciais
 * de login do hotspot. O login em si é feito pelo navegador do visitante
 * contra a RB (navegação top-level para o link-login-only, nunca fetch).
 *
 * Corpo: { txid, macAddress, handoff? }. O MAC tem que ser o do passe —
 * se o aparelho mudou, o resgate por código transfere o acesso
 * (POST /api/pix-pass/redeem). Erros sempre em linguagem leiga.
 */
export const Route = createFileRoute("/api/pix-pass/grant-paid")({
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
          const parsed = grantPaidBodySchema.safeParse(rawBody);
          if (!parsed.success) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.invalidData, 400);
          }

          const clientIp = getPixClientIp(request);
          const allowed = await consumePixRateLimit(
            admin,
            pixGrantRateLimitBucket("paid", clientIp),
            PIX_PASS_CREATE_LIMIT,
            PIX_PASS_CREATE_WINDOW_SECONDS,
          );
          if (!allowed) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.tooManyAttempts, 429, {
              "Retry-After": "60",
            });
          }

          const outcome = await grantPixPaid(admin, {
            txid: parsed.data.txid,
            macAddress: parsed.data.macAddress,
            handoffId: parsed.data.handoff ?? null,
          });

          if (outcome.outcome === "denied") {
            const status =
              outcome.reason === "pass_not_found"
                ? 404
                : outcome.reason === "mac_mismatch"
                  ? 403
                  : outcome.reason === "grant_failed"
                    ? 503
                    : 400;
            return jsonError(outcome.message, status);
          }

          return jsonOk({
            loginUrl: outcome.login.loginUrl,
            username: outcome.login.username,
            password: outcome.login.password,
            destination: outcome.login.destination,
            passSecondsLeft: outcome.passSecondsLeft,
            expiresAt: outcome.expiresAt,
          });
        } catch (error) {
          console.error("[pix-pass/grant-paid] critical error:", error);
          return jsonError(PIX_GRANT_LEIGO_ERRORS.unavailable, 500);
        }
      },
    },
  },
});
