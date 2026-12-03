import type {
  BannerArtConceptId,
  DescribeOverlayText,
} from "@/lib/banner-describe";

export type BannerCompositionInput = {
  sceneDataUrl: string;
  overlayTexts: readonly DescribeOverlayText[];
  logoDataUrl?: string | null | undefined;
  layout?: BannerArtConceptId | undefined;
};

const FONT_FAMILY = "Archivo, Inter, Arial, Helvetica, sans-serif";
const FALLBACK_ACCENT = "#22d3ee";

/**
 * Cor de destaque da marca a partir dos pixels da logo: a cor viva mais
 * presente, ignorando branco, preto e cinza. Sem cor viva, usa o ciano.
 */
export function chooseBrandAccent(rgba: ArrayLike<number>): string {
  const buckets = new Map<string, { count: number; r: number; g: number; b: number }>();
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    const r = rgba[i] ?? 0;
    const g = rgba[i + 1] ?? 0;
    const b = rgba[i + 2] ?? 0;
    const a = rgba[i + 3] ?? 0;
    if (a < 200) continue;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (max < 60 || max - min < 45) continue;
    const key = `${Math.round(r / 32)}-${Math.round(g / 32)}-${Math.round(b / 32)}`;
    const bucket = buckets.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
    bucket.count += 1;
    bucket.r += r;
    bucket.g += g;
    bucket.b += b;
    buckets.set(key, bucket);
  }
  let best: { count: number; r: number; g: number; b: number } | null = null;
  for (const bucket of buckets.values()) {
    if (!best || bucket.count > best.count) best = bucket;
  }
  if (!best || best.count < 8) return FALLBACK_ACCENT;
  const channel = (value: number) =>
    Math.round(value / best.count)
      .toString(16)
      .padStart(2, "0");
  return `#${channel(best.r)}${channel(best.g)}${channel(best.b)}`;
}

function accentTextColor(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.62 ? "#111827" : "#ffffff";
}

function extractLogoAccent(logo: HTMLImageElement | null): string {
  if (!logo) return FALLBACK_ACCENT;
  try {
    const sample = document.createElement("canvas");
    sample.width = 48;
    sample.height = 48;
    const sampleCtx = sample.getContext("2d", { willReadFrequently: true });
    if (!sampleCtx) return FALLBACK_ACCENT;
    sampleCtx.drawImage(logo, 0, 0, 48, 48);
    return chooseBrandAccent(sampleCtx.getImageData(0, 0, 48, 48).data);
  } catch {
    return FALLBACK_ACCENT;
  }
}

const WIDTH = 1280;
const HEIGHT = 720;
const TEXT_X = 64;
const TEXT_WIDTH = 560;

export function wrapBannerText(
  text: string,
  maxWidth: number,
  measure: (value: string) => number,
  maxLines = 3,
): string[] {
  const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (words.length === 0) return [];

  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (!current || measure(candidate) <= maxWidth) {
      current = candidate;
      continue;
    }
    lines.push(current);
    current = word;
    if (lines.length === maxLines - 1) break;
  }

  const consumedWords = lines.join(" ").split(" ").filter(Boolean).length;
  const remaining = words.slice(consumedWords).join(" ");
  if (remaining) lines.push(remaining);
  return lines.slice(0, maxLines);
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("image load failed"));
    image.src = dataUrl;
  });
}

function roundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function drawCover(
  ctx: CanvasRenderingContext2D,
  image: HTMLImageElement,
  width: number,
  height: number,
) {
  const scale = Math.max(width / image.naturalWidth, height / image.naturalHeight);
  const drawWidth = image.naturalWidth * scale;
  const drawHeight = image.naturalHeight * scale;
  ctx.drawImage(
    image,
    (width - drawWidth) / 2,
    (height - drawHeight) / 2,
    drawWidth,
    drawHeight,
  );
}

function fitFontSize(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  startSize: number,
  minSize: number,
  weight: number,
): number {
  let size = startSize;
  while (size > minSize) {
    ctx.font = `${weight} ${size}px ${FONT_FAMILY}`;
    if (ctx.measureText(text).width <= maxWidth) break;
    size -= 2;
  }
  ctx.font = `${weight} ${size}px ${FONT_FAMILY}`;
  return size;
}

/**
 * Compõe a cena da Cloudflare com texto, preço e logo reais. Como nada
 * aqui é desenhado pelo modelo de imagem, a ortografia é exatamente a
 * dos textos validados e a logo é o arquivo cadastrado.
 */
export async function composeBannerImage(
  input: BannerCompositionInput,
): Promise<{ dataUrl: string; mimeType: "image/jpeg" }> {
  const scene = await loadImage(input.sceneDataUrl);
  const logo = input.logoDataUrl
    ? await loadImage(input.logoDataUrl).catch(() => null)
    : null;

  const canvas = document.createElement("canvas");
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas unavailable");

  drawCover(ctx, scene, WIDTH, HEIGHT);

  const layout = input.layout ?? "close";
  const accent = extractLogoAccent(logo);
  let textStartY = 196;

  if (layout === "editorial") {
    // Painel sólido com corte diagonal: cara de peça editorial, texto
    // sempre legível e produto livre do lado direito.
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(600, 0);
    ctx.lineTo(500, HEIGHT);
    ctx.lineTo(0, HEIGHT);
    ctx.closePath();
    const panel = ctx.createLinearGradient(0, 0, 600, HEIGHT);
    panel.addColorStop(0, "rgba(8, 12, 24, 0.94)");
    panel.addColorStop(1, "rgba(8, 12, 24, 0.86)");
    ctx.fillStyle = panel;
    ctx.fill();
    ctx.strokeStyle = accent;
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.moveTo(600, 0);
    ctx.lineTo(500, HEIGHT);
    ctx.stroke();
    ctx.restore();
  } else {
    // Véu desfocado no lado do texto: além de dar leitura, apaga qualquer
    // letra que o modelo teime em desenhar na cena.
    const veil = document.createElement("canvas");
    veil.width = WIDTH;
    veil.height = HEIGHT;
    const veilCtx = veil.getContext("2d");
    if (veilCtx) {
      veilCtx.filter = "blur(18px) brightness(0.42)";
      drawCover(veilCtx, scene, WIDTH, HEIGHT);
      veilCtx.filter = "none";
      veilCtx.globalCompositeOperation = "destination-in";
      const veilGradient =
        layout === "lifestyle"
          ? veilCtx.createLinearGradient(0, 300, 0, HEIGHT)
          : veilCtx.createLinearGradient(0, 0, 860, 0);
      veilGradient.addColorStop(0, layout === "lifestyle" ? "rgba(0, 0, 0, 0)" : "rgba(0, 0, 0, 1)");
      veilGradient.addColorStop(0.62, "rgba(0, 0, 0, 1)");
      veilGradient.addColorStop(1, layout === "lifestyle" ? "rgba(0, 0, 0, 1)" : "rgba(0, 0, 0, 0)");
      veilCtx.fillStyle = veilGradient;
      veilCtx.fillRect(0, 0, WIDTH, HEIGHT);
      ctx.drawImage(veil, 0, 0);
    }

    if (layout === "lifestyle") {
      const bottomGradient = ctx.createLinearGradient(0, 280, 0, HEIGHT);
      bottomGradient.addColorStop(0, "rgba(2, 8, 23, 0)");
      bottomGradient.addColorStop(0.55, "rgba(2, 8, 23, 0.55)");
      bottomGradient.addColorStop(1, "rgba(2, 8, 23, 0.88)");
      ctx.fillStyle = bottomGradient;
      ctx.fillRect(0, 280, WIDTH, HEIGHT - 280);
      textStartY = 392;
    } else {
      const gradient = ctx.createLinearGradient(0, 0, 820, 0);
      gradient.addColorStop(0, "rgba(2, 8, 23, 0.72)");
      gradient.addColorStop(0.58, "rgba(2, 8, 23, 0.52)");
      gradient.addColorStop(0.82, "rgba(2, 8, 23, 0.14)");
      gradient.addColorStop(1, "rgba(2, 8, 23, 0)");
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, WIDTH, HEIGHT);
      const bottomGradient = ctx.createLinearGradient(0, 470, 0, HEIGHT);
      bottomGradient.addColorStop(0, "rgba(2, 8, 23, 0)");
      bottomGradient.addColorStop(1, "rgba(2, 8, 23, 0.38)");
      ctx.fillStyle = bottomGradient;
      ctx.fillRect(0, 470, WIDTH, HEIGHT - 470);
    }
  }

  // Acabamento: vinheta suave nas bordas.
  const vignette = ctx.createRadialGradient(640, 360, 420, 640, 360, 860);
  vignette.addColorStop(0, "rgba(0, 0, 0, 0)");
  vignette.addColorStop(1, "rgba(0, 0, 0, 0.28)");
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, WIDTH, HEIGHT);

  let y = textStartY;
  if (logo && logo.naturalWidth > 0 && logo.naturalHeight > 0) {
    const maxLogoWidth = 190;
    const maxLogoHeight = 92;
    const scale = Math.min(
      maxLogoWidth / logo.naturalWidth,
      maxLogoHeight / logo.naturalHeight,
    );
    const logoWidth = Math.max(1, logo.naturalWidth * scale);
    const logoHeight = Math.max(1, logo.naturalHeight * scale);
    const cardWidth = logoWidth + 28;
    const cardHeight = logoHeight + 24;

    ctx.save();
    ctx.shadowColor = "rgba(0, 0, 0, 0.35)";
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 6;
    ctx.fillStyle = "rgba(255, 255, 255, 0.96)";
    roundedRect(ctx, TEXT_X, 42, cardWidth, cardHeight, 18);
    ctx.fill();
    ctx.restore();
    ctx.drawImage(logo, TEXT_X + 14, 54, logoWidth, logoHeight);
    if (layout !== "lifestyle") y = Math.max(y, 42 + cardHeight + 58);
  }

  ctx.fillStyle = accent;
  ctx.fillRect(TEXT_X, y - 42, 72, 7);

  ctx.textBaseline = "alphabetic";
  ctx.shadowColor = "rgba(0, 0, 0, 0.45)";
  ctx.shadowBlur = 10;
  ctx.shadowOffsetY = 3;

  for (const block of input.overlayTexts.slice(0, 4)) {
    if (y > HEIGHT - 54) break;

    if (block.kind === "headline") {
      let size = block.text.length <= 20 ? 68 : block.text.length <= 32 ? 58 : 50;
      let lines: string[] = [];
      while (size >= 40) {
        ctx.font = `900 ${size}px ${FONT_FAMILY}`;
        lines = wrapBannerText(
          block.text.toUpperCase(),
          TEXT_WIDTH,
          (value) => ctx.measureText(value).width,
          3,
        );
        if (lines.every((line) => ctx.measureText(line).width <= TEXT_WIDTH)) break;
        size -= 4;
      }
      ctx.fillStyle = "#ffffff";
      for (const line of lines) {
        y += size;
        ctx.fillText(line, TEXT_X, y);
        y += 10;
      }
      y += 18;
      continue;
    }

    if (block.kind === "price") {
      const size = fitFontSize(ctx, block.text, 430, 52, 34, 800);
      const textWidth = ctx.measureText(block.text).width;
      const pillWidth = Math.min(TEXT_WIDTH, textWidth + 52);
      const pillHeight = size + 34;
      ctx.save();
      ctx.shadowColor = "rgba(0, 0, 0, 0.32)";
      ctx.shadowBlur = 16;
      ctx.shadowOffsetY = 5;
      ctx.fillStyle = accent;
      roundedRect(ctx, TEXT_X, y, pillWidth, pillHeight, 22);
      ctx.fill();
      ctx.restore();
      ctx.fillStyle = accentTextColor(accent);
      ctx.font = `800 ${size}px ${FONT_FAMILY}`;
      ctx.fillText(block.text, TEXT_X + 26, y + pillHeight - 22);
      y += pillHeight + 30;
      continue;
    }

    let size = 34;
    let lines: string[] = [];
    while (size >= 26) {
      ctx.font = `650 ${size}px ${FONT_FAMILY}`;
      lines = wrapBannerText(
        block.text,
        TEXT_WIDTH,
        (value) => ctx.measureText(value).width,
        2,
      );
      if (lines.every((line) => ctx.measureText(line).width <= TEXT_WIDTH)) break;
      size -= 2;
    }
    ctx.fillStyle = "rgba(255, 255, 255, 0.94)";
    for (const line of lines) {
      y += size;
      ctx.fillText(line, TEXT_X, y);
      y += 8;
    }
    y += 14;
  }

  return {
    dataUrl: canvas.toDataURL("image/jpeg", 0.92),
    mimeType: "image/jpeg",
  };
}
