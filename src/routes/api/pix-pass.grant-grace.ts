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
import { grantPixGrace, PIX_GRANT_LEIGO_ERRORS } from "@/lib/pix-grant.server";

const grantGraceBodySchema = z.object({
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
 * POST /api/pix-pass/grant-grace — ativa a cortesia (ARQUITETURA.md §3.2
 * e §5.1). Só no clique de "Copiar código PIX": cria o grant `pix_grace`
 * (Session-Timeout 180 s, ou 120 s em backoff; Idle-Timeout 60 s;
 * 2M/2M down/up) e devolve as credenciais de login do hotspot.
 *
 * Corpo: { txid, macAddress, handoff? } — o handoff (cookie do portal
 * cativo) é obrigatório: dele vêm o device da RB e o link-login-only.
 * Anti-abuso (§8.4): 1 cortesia ativa por vez (replay idempotente,
 * inclusive de outro passe na recompra), máx. 3 não pagas/1h por MAC,
 * circuit breaker por filial com backoff.
 * O QR continua valendo mesmo com a cortesia negada (paga por 4G/outro
 * celular). Erros sempre em linguagem leiga.
 */
export const Route = createFileRoute("/api/pix-pass/grant-grace")({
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
          const parsed = grantGraceBodySchema.safeParse(rawBody);
          if (!parsed.success) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.invalidData, 400);
          }

          const clientIp = getPixClientIp(request);
          const allowed = await consumePixRateLimit(
            admin,
            pixGrantRateLimitBucket("grace", clientIp),
            PIX_PASS_CREATE_LIMIT,
            PIX_PASS_CREATE_WINDOW_SECONDS,
          );
          if (!allowed) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.tooManyAttempts, 429, {
              "Retry-After": "60",
            });
          }

          const outcome = await grantPixGrace(admin, {
            txid: parsed.data.txid,
            macAddress: parsed.data.macAddress,
            handoffId: parsed.data.handoff ?? null,
          });

          if (outcome.outcome === "denied") {
            const status =
              outcome.reason === "pass_not_found"
                ? 404
                : outcome.reason === "grace_mac_limit" || outcome.reason === "grace_branch_limit"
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
            sessionSeconds: outcome.sessionSeconds,
            alreadyGranted: outcome.alreadyGranted,
            graceActive: true,
          });
        } catch (error) {
          console.error("[pix-pass/grant-grace] critical error:", error);
          return jsonError(PIX_GRANT_LEIGO_ERRORS.unavailable, 500);
        }
      },
    },
  },
});
