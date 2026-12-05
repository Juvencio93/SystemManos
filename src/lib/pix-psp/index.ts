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
