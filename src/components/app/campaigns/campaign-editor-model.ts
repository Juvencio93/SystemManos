import { z } from "zod";

import { supabase } from "@/integrations/supabase/client";
import type { PortalAppearance } from "@/lib/campaign-appearance";
import type { SponsorDisplayType } from "@/lib/campaign-sponsors";
import {
  CAMPAIGN_ASSETS_BUCKET,
  CAMPAIGN_ASSET_MAX_BYTES,
  MAX_CAMPAIGN_BANNER_BYTES,
  MAX_CAMPAIGN_LOGO_BYTES,
  MAX_CAMPAIGN_VIDEO_BYTES,
  MAX_CAMPAIGN_VIDEO_SECONDS,
  campaignAssetLimitLabel,
  validateCampaignAssetClaim,
  type CampaignAssetKind,
} from "@/lib/campaign-upload-validation";
import { finalizeCampaignAssetUpload } from "@/lib/storage.functions";
import { optimizeBanner, optimizeLogo } from "@/lib/image-optimization";

export const campaignSchema = z.object({
  name: z.string().trim().min(2, "Informe o nome da campanha").max(120),
  description: z.string().trim().max(600).optional(),
  target: z.string().regex(/^(company|branch|event):[0-9a-f-]{36}$/, "Selecione o local"),
  redirect_url: z.string().trim().url("URL inválida").optional().or(z.literal("")),
  // Cupom pós-login (04/12): código exibido na tela de sucesso. Vazio = sem
  // cupom (a tela não muda). Só exibição — não gera desconto nem valida uso.
  coupon_code: z.string().trim().max(40, "O código do cupom tem no máximo 40 caracteres").optional(),
  coupon_terms: z.string().trim().max(200, "A regra do cupom tem no máximo 200 caracteres").optional(),
});

export const MAX_BANNER_FILE_BYTES = MAX_CAMPAIGN_BANNER_BYTES;
export const MAX_OTHER_FILE_BYTES = MAX_CAMPAIGN_LOGO_BYTES;
export const MAX_VIDEO_FILE_BYTES = MAX_CAMPAIGN_VIDEO_BYTES;
export const MAX_VIDEO_SECONDS = MAX_CAMPAIGN_VIDEO_SECONDS;
export const VIDEO_COMPRESS_URL = "https://www.freeconvert.com/pt/video-compressor";

async function uploadImage(path: string, file: File) {
  const { error } = await supabase.storage.from("campaign-assets").upload(path, file, {
    cacheControl: "public, max-age=31536000, immutable",
    upsert: true,
    contentType: file.type,
  });
  if (error) throw error;
}

/**
 * Segundo portão do upload: depois de gravar no Storage, o servidor confere
 * o objeto gravado (MIME e tamanho reais) e só então libera o uso do caminho.
 * Se o servidor recusar, o objeto já foi apagado por ele — basta repassar a
 * mensagem amigável.
 */
async function finalizeUpload(
  kind: CampaignAssetKind,
  objectPath: string,
  file: File,
  durationSeconds?: number,
) {
  await finalizeCampaignAssetUpload({
    data: {
      bucket: CAMPAIGN_ASSETS_BUCKET,
      objectPath,
      kind,
      size: file.size,
      mimeType: file.type,
      durationSeconds,
    },
  });
}

/**
 * Traduz erros crus do Storage para pt-BR. O bucket agora impõe a allowlist
 * de MIME (erro 415) e o teto de 15 MB (erro 413) — sem isso o usuário veria
 * a mensagem em inglês da API.
 */
function storageUploadErrorMessage(fileName: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (/mime/i.test(message) || message.includes("415")) {
    return new Error(
      `O servidor recusou o arquivo ${fileName}: só são aceitos PNG, JPEG e WebP (imagens) e MP4 (vídeo).`,
    );
  }
  if (message.includes("maximum allowed size") || message.includes("413")) {
    return new Error(
      `O servidor recusou o arquivo ${fileName} por exceder o limite real do Storage.`,
    );
  }
  return new Error(`Erro no armazenamento (${fileName}): ${message}`);
}

export async function uploadCampaignAsset(companyId: string, kind: "logo" | "banner", file: File) {
  // Otimiza ANTES de validar (Frente 5): o limite vale para o arquivo que
  // vai para o Storage (WebP), não para o original — um PNG de 8 MB vira
  // WebP de ~300 KB e passa. A barreira prévia é só o teto do bucket
  // (15 MB): acima disso nem se tenta decodificar. Se a otimização
  // falhar, envia o original (fail-open) e a validação abaixo decide.
  if (file.size > CAMPAIGN_ASSET_MAX_BYTES) {
    const sizeMB = (file.size / (1024 * 1024)).toFixed(2);
    throw new Error(
      `${file.name}: o arquivo possui ${sizeMB} MB. O limite é de 15 MB por arquivo.`,
    );
  }
  let uploadFile = file;
  try {
    uploadFile = kind === "banner" ? await optimizeBanner(file) : await optimizeLogo(file);
  } catch (error) {
    // Fail-open só quando o original já passaria na validação. Se ele
    // é grande demais ou de tipo não aceito (ex.: HEIC do iPhone),
    // enviar o original só troca o erro real por "limite de 500 KB" —
    // foi o sintoma no celular. Nesse caso, erro claro na tela.
    const originalClaimError = validateCampaignAssetClaim({
      kind,
      mimeType: file.type,
      size: file.size,
    });
    if (originalClaimError) {
      throw new Error(
        `${file.name}: não consegui otimizar a imagem neste aparelho. ` +
          `Tente uma imagem menor ou envie pelo computador.`,
      );
    }
    console.warn("[uploadCampaignAsset] Otimização falhou, enviando o original:", error);
  }
  const claimError = validateCampaignAssetClaim({
    kind,
    mimeType: uploadFile.type,
    size: uploadFile.size,
  });
  if (claimError) throw new Error(`${file.name}: ${claimError}`);

  const ext = uploadFile.name.split(".").pop()?.toLowerCase() ?? "png";
  const path = `${companyId}/${kind}/${crypto.randomUUID()}.${ext}`;
  try {
    await uploadImage(path, uploadFile);
    await finalizeUpload(kind, path, uploadFile);
  } catch (error) {
    throw storageUploadErrorMessage(file.name, error);
  }
  return path;
}

export function isVideoPath(path: string) {
  const clean = path.split("?")[0] ?? path;
  return /\.mp4$/i.test(clean);
}

export function videoPosterPath(videoPath: string) {
  return videoPath.replace(/\.mp4$/i, ".jpg");
}

export function videoPosterUrl(videoUrl: string) {
  const [base, query] = videoUrl.split("?");
  const poster = (base ?? videoUrl).replace(/\.mp4$/i, ".jpg");
  return query ? `${poster}?${query}` : poster;
}

async function getVideoDurationSeconds(file: File) {
  const url = URL.createObjectURL(file);
  try {
    const video = document.createElement("video");
    video.preload = "metadata";
    video.muted = true;
    video.playsInline = true;
    const duration = await new Promise<number>((resolve, reject) => {
      video.onloadedmetadata = () => resolve(video.duration);
      video.onerror = () => reject(new Error("Não foi possível ler o vídeo."));
      video.src = url;
    });
    if (!Number.isFinite(duration)) throw new Error("Não foi possível ler a duração do vídeo.");
    return duration;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function captureVideoPoster(file: File) {
  const url = URL.createObjectURL(file);
  try {
    const video = document.createElement("video");
    video.preload = "auto";
    video.muted = true;
    video.playsInline = true;
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error("Não foi possível ler o vídeo."));
      video.src = url;
    });
    if (!video.videoWidth || !video.videoHeight) {
      throw new Error("Não foi possível ler o vídeo.");
    }
    await new Promise<void>((resolve, reject) => {
      video.onseeked = () => resolve();
      video.onerror = () => reject(new Error("Não foi possível capturar a capa do vídeo."));
      try {
        video.currentTime = Math.min(0.1, video.duration);
      } catch {
        resolve();
      }
    });
    const scale = Math.min(1, 1280 / video.videoWidth);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Não foi possível gerar a capa do vídeo.");
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (result) =>
          result ? resolve(result) : reject(new Error("Falha ao gerar a capa do vídeo.")),
        "image/jpeg",
        0.8,
      ),
    );
    const baseName = file.name.replace(/\.[^.]+$/, "") || "video";
    return new File([blob], `${baseName}.jpg`, { type: "image/jpeg", lastModified: Date.now() });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function uploadCampaignVideo(companyId: string, file: File) {
  const isMp4 =
    file.type === "video/mp4" || file.name.toLowerCase().endsWith(".mp4");
  if (!isMp4) throw new Error(`${file.name}: envie apenas vídeos MP4.`);
  if (file.size > MAX_VIDEO_FILE_BYTES) {
    const sizeMB = (file.size / (1024 * 1024)).toFixed(2);
    throw new Error(
      `O vídeo possui ${sizeMB} MB. O limite é de ${campaignAssetLimitLabel("video")} por vídeo. Comprima gratuitamente e envie de novo.`,
    );
  }
  const duration = await getVideoDurationSeconds(file);
  // Arredonda antes de comparar: vídeos "de 10s" costumam registrar 10,03s
  // (quadro extra / metadados do container). Sem isso, um vídeo de 10s era
  // recusado por uma mensagem que dizia "tem 10 segundos" — contraditória.
  const roundedSeconds = Math.round(duration);
  if (roundedSeconds > MAX_VIDEO_SECONDS) {
    throw new Error(
      `O vídeo tem ${roundedSeconds} segundos. O limite é de 10 segundos por vídeo.`,
    );
  }
  const uuid = crypto.randomUUID();
  const videoPath = `${companyId}/video/${uuid}.mp4`;
  try {
    await uploadImage(videoPath, file);
    await finalizeUpload("video", videoPath, file, roundedSeconds);
  } catch (error) {
    throw storageUploadErrorMessage(file.name, error);
  }
  let posterPath: string | null = null;
  try {
    const poster = await captureVideoPoster(file);
    posterPath = `${companyId}/video/${uuid}.jpg`;
    await uploadImage(posterPath, poster);
    // A capa é gerada no navegador (JPEG do canvas), não são bytes do usuário,
    // mas passa pelo mesmo portão do servidor — sem ele, o caminho da capa
    // aceitaria qualquer conteúdo via API direta do Storage.
    await finalizeUpload("video-poster", posterPath, poster);
  } catch (posterError) {
    console.error("Falha ao gerar a capa do vídeo, seguindo sem capa:", posterError);
    posterPath = null;
  }
  return { videoPath, posterPath };
}

export async function uploadSponsorAsset(
  companyId: string,
  kind: "sponsor-logo" | "sponsor-banner",
  file: File,
) {
  // Mesmo padrão do upload de campanha (Frente 5): otimiza antes de
  // validar — a logo do patrocinador também vira WebP ≤ 1200 px.
  if (file.size > CAMPAIGN_ASSET_MAX_BYTES) {
    const sizeMB = (file.size / (1024 * 1024)).toFixed(2);
    throw new Error(
      `${file.name}: o arquivo possui ${sizeMB} MB. O limite é de 15 MB por arquivo.`,
    );
  }
  let uploadFile = file;
  try {
    uploadFile = kind === "sponsor-banner" ? await optimizeBanner(file) : await optimizeLogo(file);
  } catch (error) {
    console.warn("[uploadSponsorAsset] Otimização falhou, enviando o original:", error);
  }
  const claimError = validateCampaignAssetClaim({
    kind,
    mimeType: uploadFile.type,
    size: uploadFile.size,
  });
  if (claimError) throw new Error(`${file.name}: ${claimError}`);
  const ext = uploadFile.name.split(".").pop()?.toLowerCase() ?? "png";
  const path = `${companyId}/${kind}/${crypto.randomUUID()}.${ext}`;
  try {
    await uploadImage(path, uploadFile);
    await finalizeUpload(kind, path, uploadFile);
  } catch (error) {
    throw storageUploadErrorMessage(file.name, error);
  }
  return path;
}

export interface SponsorDraft {
  key: string;
  persistedId: string | null;
  name: string;
  displayType: SponsorDisplayType;
  logoPath: string | null;
  logoUrl: string | null;
  bannerPath: string | null;
  bannerUrl: string | null;
  linkUrl: string;
  active: boolean;
}

export interface Campaign {
  id: string;
  name: string;
  description: string | null;
  status: "ativa" | "encerrada" | "rascunho";
  started_at: string | null;
  ended_at: string | null;
  branch_id: string | null;
  event_id: string | null;
  company_id: string;
  logo_url: string | null;
  banner_urls: string[] | null;
  redirect_url: string | null;
  coupon_code: string | null;
  coupon_terms: string | null;
  primary_color: string | null;
  accent_color: string | null;
  visual_style: string | null;
  logo_position: string | null;
  button_text: string | null;
  autoplay_enabled: boolean | null;
  show_arrows: boolean | null;
  show_indicators: boolean | null;
  show_progress_bar: boolean | null;
  quick_info_1: string | null;
  quick_info_2: string | null;
  quick_info_3: string | null;
}

export interface CampaignFormState {
  name: string;
  description: string;
  target: string;
  redirect_url: string;
  coupon_code: string;
  coupon_terms: string;
  appearance: PortalAppearance;
}

export interface UploadProgress {
  status: "idle" | "uploading" | "error";
  message?: string;
  pendingCount: number;
  totalCount: number;
}

export interface EditingCampaignState {
  id: string;
  companyId: string;
  logoUrl: string | null;
  bannerUrls: string[];
}
