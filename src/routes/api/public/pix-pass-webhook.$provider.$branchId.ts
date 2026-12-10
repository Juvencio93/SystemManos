import { createFileRoute } from "@tanstack/react-router";

import { decryptSecret, storedSecretMatches } from "@/lib/crypto.server";
import {
  consumePixRateLimit,
  findBranchPixConfig,
  findPixPassByPspPaymentId,
  findPixPassByTxid,
  getPixClientIp,
  logPixWebhookEvent,
  pixWebhookRateLimitBucket,
  updatePixWebhookEventResult,
  verifyAndRefundPixPass,
  verifyAndSettlePixPass,
  PIX_WEBHOOK_LIMIT,
  PIX_WEBHOOK_MAX_BODY_BYTES,
  PIX_WEBHOOK_WINDOW_SECONDS,
} from "@/lib/pix-pass.server";
import { getPixPspAdapter, isPixPspProvider, verifyLynxWebhookSignature } from "@/lib/pix-psp";
import { resolveBillingUnit } from "@/lib/billing-unit";

function textResponse(message: string, status: number) {
  return new Response(message, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

/**
 * POST /api/public/pix-pass-webhook/:provider/:branchId — webhook do PSP
 * do Caixa Extra (ARQUITETURA.md §5.2, um endpoint por PSP).
 *
 * O webhook é SÓ GATILHO (trava 2): nenhuma baixa acontece a partir do
 * payload. Ao receber o evento, o servidor consulta a API oficial do PSP
 * com o token daquela filial e só dá baixa se a API confirmar status +
 * valor exato + txid — com o claim atômico de 8 s antes da chamada.
 * Um webhook forjado não libera nada sozinho.
 *
 * - Asaas: valida o header `asaas-access-token` contra o token cifrado
 *   (padrão de `asaas-webhook-v2.ts`). Sem token válido → 401.
 * - Mercado Pago: o segredo de assinatura (`x-signature`) é gerado no
 *   painel do MP e não fica guardado no ManosTech — o evento é tratado
 *   como gatilho não-confiável e a confirmação é 100% pela API
 *   (`GET /v1/payments/{id}`). A assinatura sozinha nunca bastaria (§8.2).
 * - EFI Bank: chega na Entrega 2 — 400 até lá.
 * - LynxPix: webhook OPCIONAL (a venda funciona só com polling, por
 *   ordem do Gabriel — não há cadastro de webhook via API, só pelo
 *   painel da LynxPix). Se o dono configurar manualmente, a rota
 *   valida o header `X-Lynx-Signature: t=<timestamp>,v1=<hmac>`
 *   (HMAC-SHA256 de `${timestamp}.${corpo}` com o segredo do webhook
 *   cifrado em repouso, tolerância de 5 min). Sem assinatura válida
 *   → 401. Sem segredo guardado, o evento é gatilho não-confiável
 *   (padrão do Mercado Pago) e a prova continua sendo a API.
 *
 * O corpo é lido como texto cru (request.text()) antes de parsear: a
 * assinatura da LynxPix cobre `${timestamp}.${corpo}` — parsear e
 * re-serializar mudaria o corpo e quebraria a assinatura.
 * Todo evento é registrado em `wifi_pix_webhook_events` ANTES de
 * processar; retentativa do PSP vira `duplicate`, nunca segunda baixa.
 * Responde 200 rápido; erro de PSP vira `ignored`/`error` no log e o
 * polling cobre a venda.
 */
export const Route = createFileRoute("/api/public/pix-pass-webhook/$provider/$branchId")({
  server: {
    handlers: {
      POST: async ({ request, params }) => {
        try {
          const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
          const admin = supabaseAdmin as any;

          const provider = params.provider;
          const branchId = params.branchId;
          if (
            !isPixPspProvider(provider) ||
            provider === "efi" ||
            !/^[0-9a-fA-F-]{36}$/.test(branchId ?? "")
          ) {
            return textResponse("Provedor ou filial inválidos.", 400);
          }

          // A unidade de cobrança é (empresa, filial da URL): a config
          // do PSP é lida com escopo de empresa — filial desconhecida
          // continua 404 como antes.
          const { data: branch } = await admin
            .from("branches")
            .select("id, company_id")
            .eq("id", branchId)
            .maybeSingle();
          const unit = branch
            ? await resolveBillingUnit(admin, {
                companyId: branch.company_id,
                branchId: branch.id,
              })
            : null;
          const config = unit ? await findBranchPixConfig(admin, unit) : null;
          if (!config) {
            return textResponse("Configuração de recebimento não encontrada.", 404);
          }

          // Rate limit por IP (Fase 3, item 14 — M2): a rota é pública e
          // o webhook do MP / LynxPix-sem-segredo não autentica — sem
          // teto, um flood enche a tabela de log e dispara consultas
          // ao PSP. 30/min por IP dá folga para retentativas do PSP.
          const clientIp = getPixClientIp(request);
          const webhookAllowed = await consumePixRateLimit(
            admin,
            pixWebhookRateLimitBucket(clientIp),
            PIX_WEBHOOK_LIMIT,
            PIX_WEBHOOK_WINDOW_SECONDS,
          );
          if (!webhookAllowed) {
            return textResponse("Muitas requisições.", 429);
          }

          // Teto de tamanho do corpo (Fase 3, item 14 — M2): sem ele,
          // cada POST forjado vira um INSERT com o payload completo
          // na tabela de log. Checa o header antes de ler o corpo.
          const contentLength = Number(request.headers.get("content-length") ?? "0");
          if (Number.isFinite(contentLength) && contentLength > PIX_WEBHOOK_MAX_BODY_BYTES) {
            return textResponse("Payload muito grande.", 413);
          }

          // Corpo cru primeiro (o HMAC da LynxPix cobre os bytes exatos).
          let rawText: string;
          let rawBody: unknown;
          try {
            rawText = await request.text();
            if (rawText.length > PIX_WEBHOOK_MAX_BODY_BYTES) {
              return textResponse("Payload muito grande.", 413);
            }
            rawBody = JSON.parse(rawText) as unknown;
          } catch {
            return textResponse("Payload inválido.", 400);
          }

          // Asaas: valida o token do webhook ANTES de normalizar.
          let signatureValid: boolean | null = null;
          if (provider === "lynxpix") {
            // LynxPix: HMAC-SHA256 de `${timestamp}.${corpo}` com o
            // segredo do webhook (`whsec_…` do painel da LynxPix, colado
            // pelo dono na config — Fase 1, A6). Formato:
            // t=<timestamp>,v1=<hmac>. O token gerado no salvamento
            // (webhook_token_encrypted) NUNCA é esse segredo: validar
            // contra ele sempre dava 401 e o webhook da LynxPix estava
            // morto desde o dia 1. Sem whsec_ guardado, o evento segue
            // como gatilho não-confiável e a prova continua sendo a API.
            let webhookSecret: string | null = null;
            try {
              webhookSecret = config.lynxpix_webhook_secret_encrypted
                ? (decryptSecret(config.lynxpix_webhook_secret_encrypted) as string | null)
                : null;
            } catch {
              webhookSecret = null;
            }
            if (webhookSecret) {
              signatureValid = verifyLynxWebhookSignature({
                rawBodyText: rawText,
                signatureHeader: request.headers.get("X-Lynx-Signature"),
                secret: webhookSecret,
              });
              if (!signatureValid) {
                // Fase 3, item 14 (M2): requisição não autorizada NÃO
                // persiste o payload — só metadados (o flood encheria
                // a tabela com o corpo forjado).
                await logPixWebhookEvent(admin, {
                  provider,
                  branchId,
                  eventType: "unauthorized",
                  pspPaymentId: null,
                  txid: null,
                  payload: null,
                  signatureValid: false,
                });
                return textResponse("Assinatura inválida.", 401);
              }
            } else {
              // Sem segredo guardado, o evento é gatilho não-confiável —
              // a prova é a API (trava 2).
              signatureValid = false;
            }
          } else if (provider === "asaas") {
            const headerToken = request.headers.get("asaas-access-token");
            signatureValid = storedSecretMatches(config.webhook_token_encrypted, headerToken);
            if (!signatureValid) {
              // Fase 3, item 14 (M2): requisição não autorizada NÃO
              // persiste o payload — só metadados.
              await logPixWebhookEvent(admin, {
                provider,
                branchId,
                eventType: "unauthorized",
                pspPaymentId: null,
                txid: null,
                payload: null,
                signatureValid: false,
              });
              return textResponse("Token inválido.", 401);
            }
          } else {
            // Mercado Pago: sem segredo de assinatura guardado, o evento é
            // gatilho não-confiável — a prova é a API (trava 2).
            signatureValid = false;
          }

          const adapter = getPixPspAdapter(provider);
          const event = adapter.normalizeWebhookEvent(rawBody, request.headers);
          if (!event) {
            const eventId = await logPixWebhookEvent(admin, {
              provider,
              branchId,
              eventType: "unparseable",
              pspPaymentId: null,
              txid: null,
              payload: rawBody,
              signatureValid,
            });
            await updatePixWebhookEventResult(admin, eventId, "ignored");
            return textResponse("Evento ignorado.", 200);
          }

          // Log ANTES de processar (retentativa vira `duplicate`).
          const eventId = await logPixWebhookEvent(admin, {
            provider,
            branchId,
            eventType: event.rawEventType,
            pspPaymentId: event.pspPaymentId,
            txid: event.txid,
            payload: rawBody,
            signatureValid,
          });

          const pass =
            (await findPixPassByPspPaymentId(admin, provider, event.pspPaymentId)) ??
            (event.txid ? await findPixPassByTxid(admin, event.txid) : null);
          if (!pass) {
            await updatePixWebhookEventResult(admin, eventId, "ignored");
            return textResponse("Pagamento não localizado.", 200);
          }

          let result: "applied" | "duplicate" | "ignored" | "error" = "ignored";
          if (event.status === "refunded") {
            const refunded = await verifyAndRefundPixPass(admin, pass);
            result =
              refunded.outcome === "refunded"
                ? "applied"
                : refunded.outcome === "duplicate"
                  ? "duplicate"
                  : refunded.outcome === "not_verified" &&
                      (refunded.reason === "psp_unavailable" ||
                        refunded.reason === "config_unavailable")
                    ? "error"
                    : "ignored";
          } else {
            const settled = await verifyAndSettlePixPass(admin, pass, { source: "webhook" });
            result =
              settled.outcome === "applied" || settled.outcome === "refunded"
                ? "applied"
                : settled.outcome === "duplicate"
                  ? "duplicate"
                  : settled.outcome === "not_verified" &&
                      (settled.reason === "psp_unavailable" ||
                        settled.reason === "config_unavailable")
                    ? "error"
                    : "ignored";
          }

          await updatePixWebhookEventResult(admin, eventId, result);
          return textResponse("OK", 200);
        } catch (error) {
          console.error("[pix-pass-webhook] critical error:", error);
          return textResponse("Erro interno de processamento.", 500);
        }
      },
    },
  },
});
