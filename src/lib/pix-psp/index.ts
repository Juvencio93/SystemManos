/**
 * Caixa Extra v1 — adapters PSP (Entrega 1: Asaas + Mercado Pago;
 * Entrega 2: EFI Bank).
 */

import { AsaasPixPspAdapter, asaasPixPspAdapter } from "./asaas.adapter";
import { EfiPixPspAdapter, efiPixPspAdapter } from "./efi.adapter";
import { MercadoPagoPixPspAdapter, mercadoPagoPixPspAdapter } from "./mercadopago.adapter";
import type { PixPspAdapter, PixPspProvider } from "./types";

export * from "./types";
export { AsaasPixPspAdapter, asaasPixPspAdapter } from "./asaas.adapter";
export {
  EfiPixPspAdapter,
  efiPixPspAdapter,
  parseEfiCertificate,
  EFI_API_BASE_PRODUCTION,
  EFI_API_BASE_SANDBOX,
  EFI_REQUIRED_SCOPES,
  EFI_FORBIDDEN_SCOPES,
} from "./efi.adapter";
export { MercadoPagoPixPspAdapter, mercadoPagoPixPspAdapter } from "./mercadopago.adapter";

export interface PixPspOption {
  provider: PixPspProvider;
  label: string;
  /** false = opção visível mas ainda indisponível. */
  available: boolean;
}

export const PIX_PSP_OPTIONS: PixPspOption[] = [
  { provider: "asaas", label: "Asaas (recomendado)", available: true },
  { provider: "mercadopago", label: "Mercado Pago", available: true },
  { provider: "efi", label: "EFI Bank", available: true },
];

export function getPixPspAdapter(provider: PixPspProvider): PixPspAdapter {
  switch (provider) {
    case "asaas":
      return asaasPixPspAdapter;
    case "mercadopago":
      return mercadoPagoPixPspAdapter;
    case "efi":
      return efiPixPspAdapter;
    default:
      throw new Error("Provedor de recebimento desconhecido.");
  }
}
