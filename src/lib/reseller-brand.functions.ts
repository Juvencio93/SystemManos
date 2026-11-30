/**
 * White-label leve da revenda (Bloco 2) — server functions.
 *
 * - brand_name: nome que aparece como "Fornecido por [marca]" no rodapé
 *   do portal e como marca do próprio painel do revendedor.
 * - brand_logo_url: logo da revenda (mesmo teto da P1: imagem até 500 KB,
 *   bucket `brand-assets`, Cache-Control imutável). O upload é direto do
 *   navegador ao Storage (pasta `logos/<uid>/`, como a logo da plataforma)
 *   e o finalize valida tamanho/MIME e grava a URL na revenda.
 *
 * Segurança de deploy: se as colunas brand_name/brand_logo_url ainda não
 * existirem (migration não aplicada), as funções devolvem
 * `{ available: false }` ou erro amigável — nunca quebram a página.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { MAX_BRAND_LOGO_BYTES } from "@/lib/campaign-upload-validation";
import { resolveResellerScope, scopeResellerId } from "./reseller-billing.functions";

const MISSING_BRAND_SCHEMA_HINTS = ["brand_name", "brand_logo_url"];

function isMissingBrandSchema(error: { message?: string; code?: string } | null): boolean {
  if (!error) return false;
  if (error.code === "PGRST204" || error.code === "PGRST202") return true;
  const text = `${error.message ?? ""}`.toLowerCase();
  return MISSING_BRAND_SCHEMA_HINTS.some((hint) => text.includes(hint));
}

export type ResellerBrand =
  | { available: false }
  | {
      available: true;
      resellerId: string;
      name: string;
      brandName: string | null;
      brandLogoUrl: string | null;
    };

export const getResellerBrand = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) =>
    z.object({ resellerId: z.string().uuid().optional() }).parse(data),
  )
  .handler(async ({ data, context }): Promise<ResellerBrand> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const scope = await resolveResellerScope(supabaseAdmin, context.userId);
    const resellerId = scopeResellerId(scope, data.resellerId ?? null);
    const { data: reseller, error } = await (supabaseAdmin as any)
      .from("resellers")
      .select("id, name, brand_name, brand_logo_url")
      .eq("id", resellerId)
      .maybeSingle();
    if (error) {
      if (isMissingBrandSchema(error)) return { available: false };
      throw new Error("Não foi possível carregar a marca da revenda.");
    }
    if (!reseller) throw new Error("Revenda não encontrada.");
    return {
      available: true,
      resellerId: reseller.id as string,
      name: (reseller.name as string) ?? "",
      brandName: (reseller.brand_name as string | null) ?? null,
      brandLogoUrl: (reseller.brand_logo_url as string | null) ?? null,
    };
  });

/** Validador puro (testável) do nome da marca. */
export function validateResellerBrandName(data: unknown) {
  return z
    .object({
      resellerId: z.string().uuid().optional(),
      brandName: z
        .string()
        .trim()
        .max(80, "O nome da marca tem no máximo 80 caracteres.")
        .nullable(),
    })
    .parse(data);
}

export const updateResellerBrand = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) => validateResellerBrandName(data))
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const scope = await resolveResellerScope(supabaseAdmin, context.userId);
    const resellerId = scopeResellerId(scope, data.resellerId ?? null);
    const brandName = data.brandName?.trim() ? data.brandName.trim() : null;
    const { error } = await (supabaseAdmin as any)
      .from("resellers")
      .update({ brand_name: brandName, updated_at: new Date().toISOString() })
      .eq("id", resellerId);
    if (error) {
      if (isMissingBrandSchema(error)) {
        throw new Error("A marca da revenda ainda não está disponível.");
      }
      throw new Error("Não foi possível salvar o nome da marca.");
    }
    return { brandName };
  });

/**
 * Finaliza o upload da logo da revenda: mesmo portão da logo da plataforma
 * (`finalizeLogoUpload`) — pasta `logos/<uid>/`, 500 KB, PNG/JPEG/WebP —
 * e grava a URL pública em `resellers.brand_logo_url`. A URL anterior
 * continua valendo até aqui; a remoção do arquivo antigo é feita pela
 * tela (removeReplacedAsset), como na troca de logo da plataforma.
 */
export const finalizeResellerBrandLogoUpload = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) =>
    z
      .object({
        resellerId: z.string().uuid().optional(),
        bucket: z.literal("brand-assets"),
        objectPath: z.string().trim().min(1).max(500),
        // P1 (escala): 500 KB + PNG/JPEG/WebP — mesmo teto da logo da
        // plataforma; o bucket continua com 15 MB como teto, o finalize
        // é o portão efetivo.
        size: z.number().int().positive().max(MAX_BRAND_LOGO_BYTES),
        mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
      })
      .parse(data),
  )
  .handler(async ({ data, context }) => {
    if (!data.objectPath.startsWith(`logos/${context.userId}/`)) {
      throw new Error("Você não tem permissão para finalizar este upload.");
    }
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const scope = await resolveResellerScope(supabaseAdmin, context.userId);
    const resellerId = scopeResellerId(scope, data.resellerId ?? null);
    const {
      data: { publicUrl },
    } = supabaseAdmin.storage.from(data.bucket).getPublicUrl(data.objectPath);
    const { error } = await (supabaseAdmin as any)
      .from("resellers")
      .update({ brand_logo_url: publicUrl, updated_at: new Date().toISOString() })
      .eq("id", resellerId);
    if (error) {
      if (isMissingBrandSchema(error)) {
        throw new Error("A marca da revenda ainda não está disponível.");
      }
      throw new Error("Não foi possível salvar a logo da marca.");
    }
    return { publicUrl };
  });

/** Remove a logo da marca (volta a mostrar a Manos Tech). */
export const clearResellerBrandLogo = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) =>
    z.object({ resellerId: z.string().uuid().optional() }).parse(data),
  )
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const scope = await resolveResellerScope(supabaseAdmin, context.userId);
    const resellerId = scopeResellerId(scope, data.resellerId ?? null);
    const { error } = await (supabaseAdmin as any)
      .from("resellers")
      .update({ brand_logo_url: null, updated_at: new Date().toISOString() })
      .eq("id", resellerId);
    if (error) {
      if (isMissingBrandSchema(error)) {
        throw new Error("A marca da revenda ainda não está disponível.");
      }
      throw new Error("Não foi possível remover a logo da marca.");
    }
    return { cleared: true };
  });
