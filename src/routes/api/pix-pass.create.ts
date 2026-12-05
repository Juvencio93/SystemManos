import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { decryptSecret } from "@/lib/crypto.server";
import {
  consumePixRateLimit,
  generatePixTxid,
  getPixClientIp,
  normalizePixMac,
  pixCreateRateLimitBucket,
  resolvePaidPassBandwidth,
  PIX_PASS_CREATE_LIMIT,
  PIX_PASS_CREATE_WINDOW_SECONDS,
  PIX_PASS_LEIGO_ERRORS,
  PIX_PASS_QR_MINUTES,
} from "@/lib/pix-pass.server";
import { getPixPspAdapter, isPixPspProvider, type EfiCredentials } from "@/lib/pix-psp";

const createBodySchema = z.object({
  branchId: z.string().uuid(),
  planId: z.string().uuid(),
  macAddress: z.string().min(1),
  deviceType: z.string().max(40).optional(),
});

function jsonError(message: string, status: number, extraHeaders?: HeadersInit) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json", ...(extraHeaders ?? {}) },
  });
}

function jsonOk(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * POST /api/pix-pass/create — cria a cobrança PIX dinâmica e o passe
 * `pending` (ARQUITETURA.md §5.1). Não libera nada: a liberação só vem
 * da confirmação na API do PSP (polling/webhook, trava 2).
 *
 * Corpo: { branchId, planId, macAddress, deviceType? }.
 * Rate limit: 10/min por IP+MAC (§8.6). Erros sempre em linguagem leiga.
 */
export const Route = createFileRoute("/api/pix-pass/create")({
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
          const parsed = createBodySchema.safeParse(rawBody);
          if (!parsed.success) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.invalidData, 400);
          }
          const { branchId, planId } = parsed.data;

          const mac = normalizePixMac(parsed.data.macAddress);
          if (!mac) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.unknownDevice, 400);
          }

          const clientIp = getPixClientIp(request);
          const allowed = await consumePixRateLimit(
            admin,
            pixCreateRateLimitBucket(clientIp, mac),
            PIX_PASS_CREATE_LIMIT,
            PIX_PASS_CREATE_WINDOW_SECONDS,
          );
          if (!allowed) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.tooManyAttempts, 429, {
              "Retry-After": "60",
            });
          }

          const { data: plan, error: planError } = await admin
            .from("wifi_paid_plans")
            .select(
              "id, company_id, branch_id, name, duration_minutes, amount_cents, download_kbps, upload_kbps, is_active",
            )
            .eq("id", planId)
            .eq("branch_id", branchId)
            .eq("is_active", true)
            .maybeSingle();
          if (planError || !plan) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.planUnavailable, 400);
          }

          const { data: config, error: configError } = await admin
            .from("branch_pix_configs")
            .select(
              "id, company_id, branch_id, psp_provider, access_token_encrypted, pix_key, status, efi_client_id_encrypted, efi_client_secret_encrypted, certificate_encrypted, certificate_password_encrypted, efi_sandbox",
            )
            .eq("branch_id", branchId)
            .maybeSingle();
          if (
            configError ||
            !config ||
            config.status !== "active" ||
            !isPixPspProvider(config.psp_provider)
          ) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.salesUnavailable, 503);
          }

          // EFI Bank: sem token estático — o adapter obtém o OAuth2 a cada
          // operação com o certificado + client_id/secret da filial.
          let efiCredentials: EfiCredentials | null = null;
          let accessToken: string | null = null;
          if (config.psp_provider === "efi") {
            try {
              const clientId = decryptSecret(config.efi_client_id_encrypted) as string | null;
              const clientSecret = decryptSecret(config.efi_client_secret_encrypted) as
                string | null;
              const certificate = decryptSecret(config.certificate_encrypted) as string | null;
              const certificatePassword = decryptSecret(config.certificate_password_encrypted) as
                string | null;
              if (!clientId || !clientSecret || !certificate || !config.pix_key) {
                return jsonError(PIX_PASS_LEIGO_ERRORS.salesUnavailable, 503);
              }
              efiCredentials = {
                clientId,
                clientSecret,
                certificate,
                certificatePassword,
                sandbox: config.efi_sandbox === true,
              };
              accessToken = "";
            } catch {
              return jsonError(PIX_PASS_LEIGO_ERRORS.salesUnavailable, 503);
            }
          } else {
            if (!config.access_token_encrypted) {
              return jsonError(PIX_PASS_LEIGO_ERRORS.salesUnavailable, 503);
            }
            try {
              accessToken = decryptSecret(config.access_token_encrypted) as string | null;
            } catch {
              return jsonError(PIX_PASS_LEIGO_ERRORS.salesUnavailable, 503);
            }
            if (!accessToken) {
              return jsonError(PIX_PASS_LEIGO_ERRORS.salesUnavailable, 503);
            }
          }

          // Asaas cobra no cliente da EMPRESA (documento da filial, ou da
          // empresa quando a filial não tem um próprio).
          let companyDocument: string | null = null;
          let companyName: string | null = null;
          if (config.psp_provider === "asaas") {
            const { data: branch } = await admin
              .from("branches")
              .select("document, name")
              .eq("id", branchId)
              .maybeSingle();
            companyDocument = (branch as { document?: string | null } | null)?.document ?? null;
            companyName = (branch as { name?: string | null } | null)?.name ?? null;
            if (!companyDocument) {
              const { data: company } = await admin
                .from("companies")
                .select("document, name")
                .eq("id", plan.company_id)
                .maybeSingle();
              companyDocument = (company as { document?: string | null } | null)?.document ?? null;
              companyName =
                companyName ?? (company as { name?: string | null } | null)?.name ?? null;
            }
          }

          const txid = generatePixTxid(branchId);
          const qrExpiresAt = new Date(Date.now() + PIX_PASS_QR_MINUTES * 60 * 1000);

          let charge;
          try {
            const adapter = getPixPspAdapter(config.psp_provider);
            charge = await adapter.createPixCharge({
              amountCents: plan.amount_cents,
              txid,
              expiresAt: qrExpiresAt,
              description: `Wi-Fi ${plan.name}`,
              // exactOptionalPropertyTypes: só inclui quando há valor.
              ...(companyDocument ? { companyDocument } : {}),
              ...(companyName ? { companyName } : {}),
              // A EFI exige a chave PIX de destino na criação (`PUT /v2/cob`).
              ...(config.pix_key ? { pixKey: config.pix_key } : {}),
              ...(efiCredentials ? { efiCredentials } : {}),
              accessToken: accessToken ?? "",
            });
          } catch (error) {
            const message =
              error instanceof Error && error.message
                ? error.message
                : PIX_PASS_LEIGO_ERRORS.chargeFailed;
            console.error("[pix-pass/create] PSP charge error:", error);
            return jsonError(message, 503);
          }

          const bandwidth = await resolvePaidPassBandwidth(admin, plan.company_id, branchId, plan);

          const { data: pass, error: insertError } = await admin
            .from("wifi_paid_passes")
            .insert({
              company_id: plan.company_id,
              branch_id: branchId,
              plan_id: plan.id,
              plan_name: plan.name,
              duration_minutes: plan.duration_minutes,
              download_kbps: bandwidth.downloadKbps,
              upload_kbps: bandwidth.uploadKbps,
              amount_cents: plan.amount_cents,
              psp_provider: config.psp_provider,
              psp_payment_id: charge.pspPaymentId,
              txid,
              pix_payload: charge.payload,
              pix_qr_image: charge.qrCodeImage,
              status: "pending",
              mac_address: mac,
              ip_address: clientIp === "unknown" ? null : clientIp,
              device_type: parsed.data.deviceType ?? null,
              qr_expires_at: qrExpiresAt.toISOString(),
            })
            .select("txid")
            .single();
          if (insertError || !pass) {
            // A cobrança já existe no PSP e expira sozinha sem pagamento;
            // o visitante gera outro QR. Nada foi cobrado.
            console.error("[pix-pass/create] pass insert error:", insertError);
            return jsonError(PIX_PASS_LEIGO_ERRORS.chargeFailed, 503);
          }

          return jsonOk(
            {
              txid,
              pixPayload: charge.payload,
              pixQrImage: charge.qrCodeImage,
              qrExpiresAt: qrExpiresAt.toISOString(),
              planName: plan.name,
              amountCents: plan.amount_cents,
              status: "pending",
            },
            201,
          );
        } catch (error) {
          console.error("[pix-pass/create] critical error:", error);
          return jsonError(PIX_PASS_LEIGO_ERRORS.unavailable, 500);
        }
      },
    },
  },
});
