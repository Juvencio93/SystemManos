import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { Database } from "@/integrations/supabase/types";
import {
  CAMPAIGN_ASSETS_BUCKET,
  CAMPAIGN_ASSET_KINDS,
  CAMPAIGN_ASSET_MAX_BYTES,
  MAX_BRAND_LOGO_BYTES,
  MAX_CAMPAIGN_VIDEO_SECONDS,
  campaignAssetExtensionForMime,
  campaignAssetExtensionMatchesMime,
  validateCampaignAssetClaim,
  type CampaignAssetKind,
} from "@/lib/campaign-upload-validation";
import { parseMp4DurationSeconds } from "@/lib/mp4-duration";

type UserRoleRow = {
  role: string;
  company_id: string | null;
  branch_id: string | null;
  reseller_id?: string | null;
};

/**
 * Todos os papéis do usuário. Um usuário pode ter mais de uma linha em
 * user_roles (ex.: ADM + matriz) — maybeSingle() devolve erro/null nesse
 * caso e o gate recusava até o ADM. Prioridade: adm primeiro.
 */
async function fetchUserRoles(
  userClient: SupabaseClient<Database>,
  userId: string,
): Promise<UserRoleRow[]> {
  const { data } = await userClient
    .from("user_roles")
    .select("role, company_id, branch_id, reseller_id")
    .eq("user_id", userId);
  const rows = (data ?? []) as UserRoleRow[];
  return rows.sort((a, b) =>
    a.role === "adm" ? -1 : b.role === "adm" ? 1 : 0,
  );
}

async function canSignCampaignAsset(
  userClient: SupabaseClient<Database>,
  userId: string,
  path: string,
) {
  const roles = await fetchUserRoles(userClient, userId);
  const role = roles[0];
  if (!role) return false;
  if (roles.some((r) => r.role === "adm")) return true;
  const companyId = role.company_id;
  const branchId = role.branch_id;
  if (!companyId || (role.role === "filial" && !branchId)) return false;
  // Banner recém-enviado ainda não está em campaigns.banner_urls (só entra
  // no save) — sem isto o preview de banner novo era recusado. O caminho
  // nasce como <companyId>/<kind>/<uuid>.<ext> no upload, então aceitar a
  // pasta da PRÓPRIA empresa não abre caminho de outra empresa. Filial
  // continua restrita às campanhas dela (checagem abaixo).
  if (role.role !== "filial" && path.startsWith(`${companyId}/`)) return true;
  let query = userClient
    .from("campaigns")
    .select("id, logo_url, banner_urls")
    .eq("company_id", companyId);
  if (role.role === "filial" && branchId) query = query.eq("branch_id", branchId);
  const { data: campaigns } = await query;
  const accessibleCampaigns = campaigns ?? [];
  if (accessibleCampaigns.some((campaign: { logo_url: string | null; banner_urls: string[] | null }) =>
    campaign.logo_url === path || (campaign.banner_urls ?? []).includes(path),
  )) return true;

  if (accessibleCampaigns.length === 0) return false;
  const { data: sponsors } = await userClient
    .from("campaign_sponsors")
    .select("logo_path, banner_path")
    .in("campaign_id", accessibleCampaigns.map((campaign) => campaign.id));
  return (sponsors ?? []).some(
    (sponsor) => sponsor.logo_path === path || sponsor.banner_path === path,
  );
}

/**
 * Generates a signed URL for a chat attachment after verifying authorization.
 */
export const getAttachmentSignedUrl = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) =>
    z
      .object({
        attachmentId: z.string().uuid("ID do anexo inválido"),
      })
      .parse(data),
  )
  .handler(async ({ data, context }) => {
    const { supabase, userId } = context;
    const { attachmentId } = data;

    // Use the caller's authenticated Supabase session so RLS remains the
    // authorization source in Lovable, where no service key is required.
    const { data: attachment, error: attError } = await supabase
      .from("chat_attachments")
      .select(`
        id, message_id, file_name, file_path, file_size, mime_type, created_at,
        messages (
          conversation_id
        )
      `)
      .eq("id", attachmentId)
      .single();

    if (attError || !attachment) {
      console.error("[getAttachmentSignedUrl] Attachment not found:", { attachmentId, error: attError });
      throw new Error("Anexo não encontrado.");
    }

    const conversationId = (attachment.messages as any)?.conversation_id;
    if (!conversationId) {
      throw new Error("Vínculo de conversa não identificado para este anexo.");
    }

    // 2. Check if user is participant or ADM
    const { data: hasAccess, error: accessError } = await supabase.rpc("check_conversation_access", {
      _conversation_id: conversationId,
      _user_id: userId
    });

    if (accessError || !hasAccess) {
      console.warn("[getAttachmentSignedUrl] Access denied:", { userId, attachmentId, conversationId });
      throw new Error("Você não tem permissão para acessar este arquivo.");
    }

    const bucketName = "chat_attachments";

    // 3. Generate signed URL
    const { data: signedData, error: signedError } = await supabase.storage
      .from(bucketName)
      .createSignedUrl(attachment.file_path, 3600);

    if (signedError) {
      console.error("[getAttachmentSignedUrl] createSignedUrl failed", {
        attachmentId,
        bucket: bucketName,
        filePath: attachment.file_path,
        errorName: signedError.name,
        errorMessage: signedError.message,
      });
      throw new Error(`Falha ao gerar URL segura: ${signedError.message}`);
    }

    if (!signedData?.signedUrl) {
      throw new Error("Supabase não retornou signedUrl para o anexo.");
    }

    // 4. Runtime check (HEAD request)
    try {
      const response = await fetch(signedData.signedUrl, {
        method: 'GET',
        headers: {
          Range: "bytes=0-0",
        },
      });

      console.info("[getAttachmentSignedUrl] runtime check", {
        attachmentId,
        status: response.status,
        contentType: response.headers.get("content-type"),
        bucket: bucketName,
        filePath: attachment.file_path
      });

      if (response.status >= 400) {
        console.error("[getAttachmentSignedUrl] URL check failed", {
          status: response.status,
          attachmentId
        });
        throw new Error(`O arquivo existe mas o servidor de storage retornou erro ${response.status}`);
      }
    } catch (e: any) {
      console.error("[getAttachmentSignedUrl] Runtime fetch check exception:", e.message);
      // We still return the URL but log the error
    }

    return {
      attachmentId,
      signedUrl: signedData.signedUrl,
      mimeType: attachment.mime_type,
      fileName: attachment.file_name,
    };
  });

/**
 * URL pública estável para assets de campanha (bucket campaign-assets é
 * público por design — o portal cativo serve direto). Diferente da URL
 * assinada, o endereço não muda a cada chamada, então o Cache-Control
 * de 1 ano gravado no objeto funciona e o navegador/CDN segura o arquivo.
 * O gate de permissão (canSignCampaignAsset) continua na frente.
 */
export const getPublicStorageUrl = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) =>
    z
      .object({
        bucket: z.literal("campaign-assets"),
        path: z.string().trim().min(1).max(500),
      })
      .parse(data),
  )
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    if (!(await canSignCampaignAsset(context.supabase, context.userId, data.path))) {
      throw new Error("Você não tem permissão para acessar este arquivo.");
    }
    const {
      data: { publicUrl },
    } = supabaseAdmin.storage.from(data.bucket).getPublicUrl(data.path);
    return publicUrl;
  });

export const finalizeLogoUpload = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) =>
    z
      .object({
        bucket: z.literal("brand-assets"),
        objectPath: z.string().trim().min(1).max(500),
        // P1 (escala): 500 KB + PNG/JPEG/WebP — o limite vale para o
        // arquivo final (WebP otimizado). O bucket continua com 15 MB
        // como teto — o finalize é o portão efetivo, mesmo padrão do
        // `campaign-assets` (bucket 15 MB, tetos por tipo).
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
    const {
      data: { publicUrl },
    } = supabaseAdmin.storage.from(data.bucket).getPublicUrl(data.objectPath);
    return { publicUrl };
  });

/**
 * Quem pode finalizar um objeto do `campaign-assets`: ADM (tudo), o dono
 * da pasta `users/<uid>/` (logo de empresa/filial) ou quem tem acesso à
 * empresa do primeiro segmento do caminho — o mesmo critério da policy de
 * INSERT do Storage (`can_access_company_storage`). Caminhos fora desses
 * casos (ex.: `banner-describe/<empresa>/...`, que só o servidor grava)
 * só passam para ADM.
 */
async function canFinalizeCampaignAsset(
  userClient: SupabaseClient<Database>,
  userId: string,
  objectPath: string,
) {
  if (objectPath.startsWith(`users/${userId}/`)) return true;
  const roles = await fetchUserRoles(userClient, userId);
  if (roles.length === 0) return false;
  if (roles.some((r) => r.role === "adm")) return true;
  const firstSegment = objectPath.split("/")[0] ?? "";
  const uuidPattern =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!uuidPattern.test(firstSegment)) return false;
  // Mesmo critério da policy de INSERT do Storage
  // (private.can_access_company_storage). NÃO chamar via RPC: a função foi
  // movida para o schema private (migration 20260904013806) e o PostgREST
  // só expõe o schema public — o RPC retornava erro/null e o finalize
  // recusava todo upload de matriz/filial/revenda em pasta de empresa.
  if (
    roles.some(
      (r) =>
        (r.role === "matriz" || r.role === "filial") &&
        r.company_id === firstSegment,
    )
  ) {
    return true;
  }
  const resellerIds = roles
    .filter((r) => r.role === "revenda" && r.reseller_id)
    .map((r) => r.reseller_id as string);
  if (resellerIds.length === 0) return false;
  const { data: company } = await userClient
    .from("companies")
    .select("id, reseller_id")
    .eq("id", firstSegment)
    .maybeSingle();
  if (!company?.reseller_id || !resellerIds.includes(company.reseller_id)) {
    return false;
  }
  const { data: reseller } = await userClient
    .from("resellers")
    .select("id, status")
    .eq("id", company.reseller_id)
    .maybeSingle();
  return reseller?.status === "ativa";
}

/**
 * Quem pode apagar um objeto do Storage ao trocar um asset (Frente 1).
 * `campaign-assets` reutiliza o mesmo critério do finalize (dono da pasta
 * `users/<uid>/`, ADM ou acesso à empresa do primeiro segmento).
 * `brand-assets` e `chat-avatars` são pastas por usuário: só o próprio
 * dono do prefixo `<uid>/` (ou `logos/<uid>/`) — ou ADM.
 */
async function canRemoveStoredAsset(
  userClient: SupabaseClient<Database>,
  userId: string,
  bucket: "campaign-assets" | "brand-assets" | "chat-avatars",
  objectPath: string,
) {
  if (bucket === "campaign-assets") {
    return canFinalizeCampaignAsset(userClient, userId, objectPath);
  }
  const { data: role } = await userClient
    .from("user_roles")
    .select("role")
    .eq("user_id", userId)
    .maybeSingle();
  if (role?.role === "adm") return true;
  if (bucket === "brand-assets") return objectPath.startsWith(`logos/${userId}/`);
  return objectPath.startsWith(`${userId}/`);
}

/**
 * Finaliza um upload no bucket `campaign-assets` validando, no servidor,
 * o objeto que foi de fato gravado no Storage — mesmo padrão do
 * `finalizeLogoUpload`, mas conferindo o metadado real em vez de confiar
 * no que o cliente declarou.
 *
 * O upload continua direto do navegador ao Storage (o bucket impõe a
 * allowlist de MIME e o teto de 15 MB — migration
 * `20261112210000_campaign_assets_allowed_mime_types`), e esta função é o
 * segundo portão: lê `size`/`mimetype` gravados, compara com a regra do
 * tipo de asset e com a extensão do caminho e, se qualquer coisa divergir,
 * APAGA o objeto e recusa com erro amigável em pt-BR. Sem ela, um cliente
 * malicioso poderia declarar um MIME permitido e gravar outro conteúdo.
 *
 * A duração do vídeo (`durationSeconds`) é um primeiro portão: o cliente
 * declara e o servidor confere o valor declarado — mas a prova real está
 * no arquivo: para `kind === "video"`, o handler baixa o MP4 gravado e
 * lê a duração do cabeçalho (`mvhd`, ver `mp4-duration.ts`). Um cliente
 * que declarar menos que o real não passa; se o arquivo não der para ler,
 * aceita com log (fail-open — o cliente já validou e o teto de 3 MB
 * continua valendo).
 *
 * O zod aqui só delimita formato; a regra de negócio com mensagem amigável
 * fica no handler, via `validateCampaignAssetClaim` (a mesma do front).
 */
export const finalizeCampaignAssetUpload = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) =>
    z
      .object({
        bucket: z.literal(CAMPAIGN_ASSETS_BUCKET),
        objectPath: z.string().trim().min(1).max(500),
        kind: z.enum(CAMPAIGN_ASSET_KINDS),
        size: z.number().int().positive().max(CAMPAIGN_ASSET_MAX_BYTES),
        mimeType: z.string().trim().min(1).max(100),
        durationSeconds: z.number().min(0).max(600).optional(),
      })
      .parse(data),
  )
  .handler(async ({ data, context }) => {
    const claimError = validateCampaignAssetClaim({
      kind: data.kind as CampaignAssetKind,
      mimeType: data.mimeType,
      size: data.size,
      durationSeconds: data.durationSeconds,
    });
    if (claimError) throw new Error(claimError);
    if (
      data.objectPath.includes("..") ||
      data.objectPath.includes("\\") ||
      data.objectPath.startsWith("/")
    ) {
      throw new Error("Caminho de arquivo inválido.");
    }
    if (!(await canFinalizeCampaignAsset(context.supabase, context.userId, data.objectPath))) {
      throw new Error("Você não tem permissão para finalizar este upload.");
    }

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const bucket = supabaseAdmin.storage.from(data.bucket);
    const slash = data.objectPath.lastIndexOf("/");
    if (slash <= 0) throw new Error("Caminho de arquivo inválido.");
    const dir = data.objectPath.slice(0, slash);
    const fileName = data.objectPath.slice(slash + 1);
    const { data: listed, error: listError } = await bucket.list(dir, {
      limit: 10,
      search: fileName,
    });
    const stored = (listed ?? []).find((entry) => entry.name === fileName);
    if (listError || !stored) {
      throw new Error("Arquivo não encontrado no armazenamento. Envie o arquivo novamente.");
    }
    const storedMime = (stored.metadata as { mimetype?: unknown } | null)?.mimetype;
    const storedSize = (stored.metadata as { size?: unknown } | null)?.size;
    const rejectStored = async (message: string): Promise<never> => {
      // Objeto fora da regra não fica servido no bucket público.
      await bucket.remove([data.objectPath]).catch(() => undefined);
      throw new Error(message);
    };
    if (typeof storedMime !== "string" || typeof storedSize !== "number") {
      await rejectStored("Não foi possível conferir o arquivo enviado. Envie novamente.");
    }
    const realError = validateCampaignAssetClaim({
      kind: data.kind as CampaignAssetKind,
      mimeType: storedMime as string,
      size: storedSize as number,
      durationSeconds: data.durationSeconds,
    });
    if (realError) await rejectStored(realError);
    if (storedMime !== data.mimeType || storedSize !== data.size) {
      await rejectStored(
        "O arquivo gravado não corresponde ao arquivo enviado. Envie novamente.",
      );
    }
    if (!campaignAssetExtensionMatchesMime(fileName, storedMime as string)) {
      const expected = campaignAssetExtensionForMime(storedMime as string);
      await rejectStored(
        `A extensão do arquivo não corresponde ao tipo do arquivo (esperado .${expected ?? "?"}).`,
      );
    }
    if (data.kind === "video") {
      // Frente 5 — duração conferida no servidor: baixa o MP4 gravado e
      // lê a duração real do cabeçalho (`mvhd`). Um cliente que declarar
      // `durationSeconds` menor que o real não passa — o objeto é apagado
      // e o upload recusado. Se o arquivo não der para baixar ou ler,
      // aceita com log (fail-open).
      try {
        const { data: videoBlob, error: downloadError } = await bucket.download(
          data.objectPath,
        );
        if (!downloadError && videoBlob) {
          const realDuration = parseMp4DurationSeconds(await videoBlob.arrayBuffer());
          if (realDuration !== null && Math.round(realDuration) > MAX_CAMPAIGN_VIDEO_SECONDS) {
            await rejectStored(
              `O vídeo tem ${Math.round(realDuration)} segundos. O limite é de ${MAX_CAMPAIGN_VIDEO_SECONDS} segundos por vídeo.`,
            );
          }
        } else {
          console.warn(
            "[finalizeCampaignAssetUpload] Não foi possível baixar o vídeo para conferir a duração.",
          );
        }
      } catch (error) {
        console.warn(
          "[finalizeCampaignAssetUpload] Não foi possível conferir a duração do vídeo:",
          error,
        );
      }
    }
    const {
      data: { publicUrl },
    } = bucket.getPublicUrl(data.objectPath);
    return { publicUrl };
  });

/**
 * Apaga o arquivo antigo do Storage quando um asset é trocado por um
 * novo (Frente 1 da correção de storage). Best-effort por design: a
 * remoção nunca joga erro para o chamador — falha só é logada — porque
 * o arquivo novo já foi salvo e o velho é lixo órfão, não dado crítico.
 * Sem ela, cada troca de banner/logo/vídeo/avatar deixava o arquivo
 * velho no bucket para sempre (vazamento medido em 23/11/2026: só a
 * pasta de banners do Boteco tinha 31 órfãos, ~132 MB).
 */
export const replaceStoredAsset = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) =>
    z
      .object({
        bucket: z.enum(["campaign-assets", "brand-assets", "chat-avatars"]),
        oldPath: z.string().trim().min(1).max(500),
        newPath: z.string().trim().min(1).max(500).nullable().optional(),
      })
      .parse(data),
  )
  .handler(async ({ data, context }) => {
    if (data.newPath != null && data.newPath === data.oldPath) return { removed: false };
    if (
      data.oldPath.includes("..") ||
      data.oldPath.includes("\\") ||
      data.oldPath.startsWith("/")
    ) {
      console.warn("[replaceStoredAsset] Caminho inválido recusado:", { bucket: data.bucket });
      return { removed: false };
    }
    if (
      !(await canRemoveStoredAsset(context.supabase, context.userId, data.bucket, data.oldPath))
    ) {
      console.warn("[replaceStoredAsset] Sem permissão para remover:", {
        bucket: data.bucket,
        userId: context.userId,
      });
      return { removed: false };
    }
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin.storage.from(data.bucket).remove([data.oldPath]);
    if (error) {
      console.warn("[replaceStoredAsset] Falha ao remover (best-effort):", {
        bucket: data.bucket,
        error: error.message,
      });
      return { removed: false };
    }
    return { removed: true };
  });
