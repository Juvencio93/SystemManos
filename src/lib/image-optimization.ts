/**
 * Otimização de imagens no navegador (Frente 5 da correção de storage).
 *
 * O padrão é o mesmo do antigo `optimizeBanner`: decodifica, redimensiona
 * para um teto e converte para WebP. A imagem que chega ao Storage é a
 * otimizada — o original (PNG de vários MB) nunca é enviado. Se a
 * otimização falhar por qualquer motivo, o chamador envia o original
 * (fail-open, como já fazia o `optimizeBanner`): uma logo grande é
 * melhor que nenhum upload.
 *
 * Tetos (Frente 5): banner 1600×900, logo 1200×1200, qualidade WebP 0.8.
 */

const BANNER_MAX_WIDTH = 1600;
const BANNER_MAX_HEIGHT = 900;
const BANNER_WEBP_QUALITY = 0.8;
const LOGO_MAX_WIDTH = 1200;
const LOGO_MAX_HEIGHT = 1200;
const LOGO_WEBP_QUALITY = 0.8;

async function decodeImage(file: File) {
  if (typeof createImageBitmap === "function") return createImageBitmap(file);
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.decoding = "async";
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function optimizeImageToWebp(
  file: File,
  maxWidth: number,
  maxHeight: number,
  quality: number,
  fallbackName: string,
  trimTransparent = false,
) {
  const image = await decodeImage(file);
  const sourceWidth = image.width;
  const sourceHeight = image.height;
  const scale = Math.min(1, maxWidth / sourceWidth, maxHeight / sourceHeight);
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Não foi possível otimizar a imagem neste navegador.");
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(image, 0, 0, width, height);
  // Logo: recorta a margem transparente para a arte ocupar o espaço de
  // exibição (PNG oficial costuma vir com respiro; sem recorte ela
  // aparece pequena sobre o cartão). Alpha preservado: sem fill de fundo.
  if (trimTransparent) {
    const data = context.getImageData(0, 0, width, height).data;
    let minX = width, minY = height, maxX = -1, maxY = -1;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      if ((data[(y * width + x) * 4 + 3] ?? 0) > 8) {
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
    if (maxX >= minX && maxY >= minY && (minX > 0 || minY > 0 || maxX < width - 1 || maxY < height - 1)) {
      const cropped = document.createElement("canvas");
      cropped.width = maxX - minX + 1; cropped.height = maxY - minY + 1;
      cropped.getContext("2d")?.drawImage(canvas, minX, minY, cropped.width, cropped.height, 0, 0, cropped.width, cropped.height);
      canvas.width = cropped.width; canvas.height = cropped.height;
      context.drawImage(cropped, 0, 0);
    }
  }
  if ("close" in image && typeof image.close === "function") image.close();
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (result) => (result ? resolve(result) : reject(new Error("Falha ao converter a imagem."))),
      "image/webp",
      quality,
    ),
  );
  const baseName = file.name.replace(/\.[^.]+$/, "") || fallbackName;
  return new File([blob], `${baseName}.webp`, { type: "image/webp", lastModified: Date.now() });
}

/** Banner de campanha / patrocinador: WebP, teto 1600×900. */
export async function optimizeBanner(file: File) {
  return optimizeImageToWebp(file, BANNER_MAX_WIDTH, BANNER_MAX_HEIGHT, BANNER_WEBP_QUALITY, "banner");
}

/** Logo (campanha, patrocinador, empresa, filial): WebP, teto 1200×1200. */
export async function optimizeLogo(file: File) {
  return optimizeImageToWebp(file, LOGO_MAX_WIDTH, LOGO_MAX_HEIGHT, LOGO_WEBP_QUALITY, "logo", true);
}
