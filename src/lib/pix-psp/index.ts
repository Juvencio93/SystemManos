/**
 * Caixa Extra v1 — adapters PSP (Entrega 1: Asaas + Mercado Pago;
 * Entrega 2: EFI Bank; 4ª opção: LynxPix, para comércios sem CNPJ).
 * A EFI Bank chega na Entrega 2: getPixPspAdapter('efi') lança erro até lá.
 */

import { AsaasPixPspAdapter, asaasPixPspAdapter } from "./asaas.adapter";
import {
  LynxPixPixPspAdapter,
  lynxPixPspAdapter,
  LYNXPIX_API_BASE,
  LYNXPIX_MIN_CHARGE_CENTS,
  lynxPixModeFromKey,
  normalizePixKeyForComparison,
  verifyLynxWebhookSignature,
} from "./lynxpix.adapter";
import {
  MercadoPagoPixPspAdapter,
  mercadoPagoPixPspAdapter,
} from "./mercadopago.adapter";
import type { PixPspAdapter, PixPspProvider } from "./types";

export * from "./types";
export { AsaasPixPspAdapter, asaasPixPspAdapter } from "./asaas.adapter";
export {
  LynxPixPixPspAdapter,
  lynxPixPspAdapter,
  LYNXPIX_API_BASE,
  LYNXPIX_MIN_CHARGE_CENTS,
  lynxPixModeFromKey,
  normalizePixKeyForComparison,
  verifyLynxWebhookSignature,
} from "./lynxpix.adapter";
export {
  MercadoPagoPixPspAdapter,
  mercadoPagoPixPspAdapter,
} from "./mercadopago.adapter";

export interface PixPspOption {
  provider: PixPspProvider;
  label: string;
  /** false = opção visível mas ainda indisponível (EFI até a Entrega 2). */
  available: boolean;
}

export const PIX_PSP_OPTIONS: PixPspOption[] = [
  { provider: "asaas", label: "Asaas (recomendado)", available: true },
  { provider: "mercadopago", label: "Mercado Pago", available: true },
  { provider: "lynxpix", label: "LynxPix (sem CNPJ)", available: true },
  { provider: "efi", label: "EFI Bank (em breve)", available: false },
];

export function getPixPspAdapter(provider: PixPspProvider): PixPspAdapter {
  switch (provider) {
    case "asaas":
      return asaasPixPspAdapter;
    case "mercadopago":
      return mercadoPagoPixPspAdapter;
    case "lynxpix":
      return lynxPixPspAdapter;
    case "efi":
      throw new Error("EFI Bank chega na Entrega 2 do Caixa Extra v1.");
    default:
      throw new Error("Provedor de recebimento desconhecido.");
  }
}

export function pixPspShortLabel(provider: PixPspProvider | string | null): string {
  switch (provider) {
    case "asaas":
      return "Asaas";
    case "mercadopago":
      return "Mercado Pago";
    case "lynxpix":
      return "LynxPix";
    case "efi":
      return "EFI Bank";
    default:
      return "o recebimento";
  }
}

/**
 * Valor mínimo da cobrança por PSP, em centavos (Fase 3, item 19 — M11).
 * Só a LynxPix tem mínimo documentado no adapter (R$ 2,00); Asaas e
 * Mercado Pago não têm mínimo próprio além de > 0.
 */
export function pixPspMinChargeCents(provider: PixPspProvider): number | null {
  if (provider === "lynxpix") return LYNXPIX_MIN_CHARGE_CENTS;
  return null;
}

/**
 * Valida o valor do plano contra o mínimo do PSP (Fase 3, item 19 —
 * M11): antes o plano aceitava qualquer valor > 0 e o cliente só
 * descobria o mínimo na hora de gerar o QR ("Não consegui gerar o
 * PIX"). Devolve a mensagem leiga ou null quando o valor vale.
 */
export function validatePlanAmountForPsp(
  provider: PixPspProvider,
  amountCents: number,
): string | null {
  const min = pixPspMinChargeCents(provider);
  if (min === null || amountCents >= min) return null;
  const label = provider === "lynxpix" ? "LynxPix" : provider;
  const minBrl = (min / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
  return `O valor mínimo por PIX na ${label} é ${minBrl}. Ajuste o preço do plano e tente de novo.`;
}
