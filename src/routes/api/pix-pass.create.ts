import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { decryptSecret } from "@/lib/crypto.server";
import {
  consumePixRateLimit,
  findBranchPixConfig,
  generatePixTxid,
  getPixClientIp,
  isReusablePendingPixPass,
  normalizePixMac,
  pixCreateBranchRateLimitBucket,
  pixCreateRateLimitBucket,
  resolvePaidPassBandwidth,
  PIX_PASS_CREATE_BRANCH_LIMIT,
  PIX_PASS_CREATE_BRANCH_WINDOW_SECONDS,
  PIX_PASS_CREATE_LIMIT,
  PIX_PASS_CREATE_WINDOW_SECONDS,
  PIX_PASS_LEIGO_ERRORS,
  PIX_PASS_QR_MINUTES,
} from "@/lib/pix-pass.server";
import { resolveBillingUnit } from "@/lib/billing-unit";
import { getPixPspAdapter, isPixPspProvider, lynxPixModeFromKey } from "@/lib/pix-psp";
import { validatePixCreateHandoff } from "@/lib/pix-grant.server";

const createBodySchema = z.object({
  branchId: z.string().uuid(),
  planId: z.string().uuid(),
  macAddress: z.string().min(1),
  deviceType: z.string().max(40).optional(),
  // Fase 2 (auditoria A8): o portal manda o handoff cativo; com ele
  // expirado, a cobrança nem é gerada (a cortesia falharia depois).
  handoff: z.string().min(1).max(200).optional(),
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
 * Rate limit: 10/min por IP + 60/min por filial (Fase 3, item 14 — M1).
 * Erros sempre em linguagem leiga.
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
            pixCreateRateLimitBucket(clientIp),
            PIX_PASS_CREATE_LIMIT,
            PIX_PASS_CREATE_WINDOW_SECONDS,
          );
          if (!allowed) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.tooManyAttempts, 429, {
              "Retry-After": "60",
            });
          }

          // Teto por filial (Fase 3, item 14 — M1): girar o MAC não abre
          // balde novo, mas uma filial sob ataque distribuído (vários
          // IPs) ainda precisa de teto próprio — cada create gera uma
          // cobrança real no PSP + uma linha no banco.
          const branchAllowed = await consumePixRateLimit(
            admin,
            pixCreateBranchRateLimitBucket(branchId),
            PIX_PASS_CREATE_BRANCH_LIMIT,
            PIX_PASS_CREATE_BRANCH_WINDOW_SECONDS,
          );
          if (!branchAllowed) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.tooManyAttempts, 429, {
              "Retry-After": "60",
            });
          }

          // A unidade de cobrança é (empresa da filial, filial do corpo):
          // sem ela (filial desconhecida) não há plano nem config para
          // vender — 400 `planUnavailable` como antes.
          const { data: branchRow } = await admin
            .from("branches")
            .select("id, company_id")
            .eq("id", branchId)
            .maybeSingle();
          const unit = branchRow
            ? await resolveBillingUnit(admin, {
                companyId: branchRow.company_id,
                branchId: branchRow.id,
              })
            : null;
          if (!unit) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.planUnavailable, 400);
          }

          const { data: plan, error: planError } = await admin
            .from("wifi_paid_plans")
            .select(
              "id, company_id, branch_id, name, duration_minutes, amount_cents, download_kbps, upload_kbps, is_active",
            )
            .eq("id", planId)
            .eq("company_id", unit.companyId)
            .eq("branch_id", unit.branchId)
            .eq("is_active", true)
            .maybeSingle();
          if (planError || !plan) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.planUnavailable, 400);
          }

          // Erro de leitura da config = venda indisponível (503), como
          // antes — nunca 500 técnico para o visitante.
          let config: Awaited<ReturnType<typeof findBranchPixConfig>> = null;
          try {
            config = await findBranchPixConfig(admin, unit);
          } catch {
            return jsonError(PIX_PASS_LEIGO_ERRORS.salesUnavailable, 503);
          }
          if (
            !config ||
            config.status !== "active" ||
            !isPixPspProvider(config.psp_provider) ||
            config.psp_provider === "efi" ||
            !config.access_token_encrypted
          ) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.salesUnavailable, 503);
          }

          let accessToken: string | null;
          try {
            accessToken = decryptSecret(config.access_token_encrypted) as string | null;
          } catch {
            return jsonError(PIX_PASS_LEIGO_ERRORS.salesUnavailable, 503);
          }
          if (!accessToken) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.salesUnavailable, 503);
          }

          // Fase 0 (auditoria C1): chave de testes da LynxPix salva antes
          // desta trava não pode vender — o QR nunca receberia PIX real.
          if (
            config.psp_provider === "lynxpix" &&
            lynxPixModeFromKey(accessToken) === "test"
          ) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.salesUnavailable, 503);
          }

          // Mesma guarda para o Mercado Pago: token de testes salvo antes
          // desta trava não pode vender — o QR nunca receberia PIX real.
          if (config.psp_provider === "mercadopago" && accessToken.startsWith("TEST-")) {
            return jsonError(PIX_PASS_LEIGO_ERRORS.salesUnavailable, 503);
          }

          // Asaas cobra no cliente da EMPRESA (documento da filial, ou da
          // empresa quando a filial não tem um próprio).
          let companyDocument: string | null = null;
          let companyName: string | null = null;
          if (config.psp_provider === "asaas") {
            const { data: branch } = await admin
              .from("branches")
              .select("document, name")
              .eq("id", unit.branchId)
              .maybeSingle();
            companyDocument = (branch as { document?: string | null } | null)?.document ?? null;
            companyName = (branch as { name?: string | null } | null)?.name ?? null;
            if (!companyDocument) {
              const { data: company } = await admin
                .from("companies")
                .select("document, name")
                .eq("id", unit.companyId)
                .maybeSingle();
              companyDocument = (company as { document?: string | null } | null)?.document ?? null;
              companyName =
                companyName ?? (company as { name?: string | null } | null)?.name ?? null;
            }
          }

          // Fase 0 (auditoria C4): mesmo aparelho com QR ainda vivo não
          // gera segunda cobrança — devolve o QR existente (evita pagar 2x
          // pelo mesmo tempo). Se a consulta falhar, segue criando (a venda
          // nunca pode travar por causa desta checagem).
          const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
          const { data: existingPending, error: existingPendingError } = await admin
            .from("wifi_paid_passes")
            .select(
              "txid, pix_payload, pix_qr_image, qr_expires_at, plan_name, amount_cents, status",
            )
            .eq("company_id", unit.companyId)
            .eq("branch_id", unit.branchId)
            .eq("mac_address", mac)
            .eq("status", "pending")
            .gte("created_at", twoHoursAgo)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
          if (existingPendingError) {
            console.error("[pix-pass/create] pending reuse lookup error:", existingPendingError);
          }
          if (existingPending && isReusablePendingPixPass(existingPending)) {
            return jsonOk(
              {
                txid: existingPending.txid,
                pixPayload: existingPending.pix_payload,
                pixQrImage: existingPending.pix_qr_image,
                qrExpiresAt: existingPending.qr_expires_at,
                planName: existingPending.plan_name,
                amountCents: existingPending.amount_cents,
                status: "pending",
                reused: true,
              },
              200,
            );
          }

          const txid = generatePixTxid(branchId);
          const qrExpiresAt = new Date(Date.now() + PIX_PASS_QR_MINUTES * 60 * 1000);

          // Fase 2 (auditoria A8): handoff expirado → nem gera a cobrança.
          // Fica DEPOIS do reuso (um QR vivo devolvido não é cobrança nova)
          // e ANTES da chamada ao PSP (nada de cobrar para depois travar).
          const handoffCheck = await validatePixCreateHandoff(admin, parsed.data.handoff);
          if (!handoffCheck.ok) {
            return jsonError(handoffCheck.message, 410);
          }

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
              accessToken,
            });
          } catch (error) {
            const message =
              error instanceof Error && error.message
                ? error.message
                : PIX_PASS_LEIGO_ERRORS.chargeFailed;
            console.error("[pix-pass/create] PSP charge error:", error);
            return jsonError(message, 503);
          }

          const bandwidth = await resolvePaidPassBandwidth(
            admin,
            unit.companyId,
            unit.branchId,
            plan,
          );

          const { data: pass, error: insertError } = await admin
            .from("wifi_paid_passes")
            .insert({
              company_id: unit.companyId,
              branch_id: unit.branchId,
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
