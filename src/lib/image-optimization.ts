/**
 * Otimização de imagens no navegador (Frente 5 da correção de storage).
 *
 * Decodifica, redimensiona para um teto e converte para WebP, reduzindo
 * qualidade e/ou dimensões em passos até caber no limite de 500 KB do
 * Storage. A validação de tamanho vale sobre o RESULTADO otimizado —
 * nunca sobre o original (banner PNG de 2,55 MB tem que otimizar e
 * passar, como a tela promete).
 *
 * Safari/iOS não exporta WebP do canvas: `toBlob("image/webp")` devolve
 * PNG (fallback da especificação), que INFLA o arquivo — foi assim que
 * a logo oficial de 291 KB virou "mais de 500 KB" e o banner de 2,55 MB
 * continuou com 2,55 MB rotulado como WebP. Por isso conferimos o tipo
 * real do blob: sem WebP, logo sai em PNG (alpha preservado) reduzindo
 * as dimensões até caber, e banner sai em JPEG (sem alpha) com
 * qualidade decrescente. O arquivo final sempre carrega o tipo e a
 * extensão reais.
 *
 * Tetos: banner 1600×900, logo 1200×1200, resultado ≤ 500 KB.
 */

const BANNER_MAX_WIDTH = 1600;
const BANNER_MAX_HEIGHT = 900;
const LOGO_MAX_WIDTH = 1200;
const LOGO_MAX_HEIGHT = 1200;

/** Limite do arquivo que vai para o Storage (logo e banner). */
export const OPTIMIZED_IMAGE_MAX_BYTES = 500 * 1024;

export interface EncodeStep {
  /** Fator sobre as dimensões já limitadas ao teto (1 = teto). */
  scale: number;
  /** Qualidade do encoder com perdas (WebP/JPEG); ignorada no PNG. */
  quality: number;
}

/**
 * Passos de redução: primeiro qualidade (mantém resolução), depois
 * dimensões. O último passo (0,3× ≈ 480×270 no banner, 360×360 na
 * logo) cabe em 500 KB mesmo em PNG detalhado.
 */
export const ENCODE_STEPS: readonly EncodeStep[] = [
  { scale: 1, quality: 0.8 },
  { scale: 1, quality: 0.65 },
  { scale: 0.85, quality: 0.65 },
  { scale: 0.7, quality: 0.6 },
  { scale: 0.55, quality: 0.55 },
  { scale: 0.42, quality: 0.5 },
  { scale: 0.3, quality: 0.45 },
];

async function decodeImage(file: File) {
  // Safari/iOS: createImageBitmap existe, mas pode recusar arquivo
  // grande/detalhado (banner de 2,55 MB) — sem fallback, a otimização
  // inteira falhava, o original era enviado e a validação recusava
  // pelos 500 KB. A logo da empresa sempre decodificou com <img> e
  // funcionou no mesmo aparelho: mesmo caminho aqui como reserva.
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(file);
    } catch {
      // cai para o <img> abaixo
    }
  }
  const url = URL.createObjectURL(file);
  const image = new Image();
  image.decoding = "async";
  image.src = url;
  try {
    await image.decode();
  } catch {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () =>
        reject(new Error("Não foi possível ler a imagem neste aparelho."));
      if (image.complete && image.naturalWidth > 0) resolve();
    });
  }
  // Não revogar a URL aqui: no Safari o desenho no canvas pode
  // precisar dela depois do decode. Quem chama revoga após desenhar
  // via `cleanup` — ver optimizeImage.
  return Object.assign(image, { __objectUrl: url });
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number) {
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (result) => (result ? resolve(result) : reject(new Error("Falha ao converter a imagem."))),
      type,
      quality,
    ),
  );
}

const EXTENSION_BY_MIME: Record<string, string> = {
  "image/webp": "webp",
  "image/png": "png",
  "image/jpeg": "jpg",
};

/**
 * Codifica um canvas já desenhado (logo com fundo removido, banner,
 * etc.) reduzindo em passos até caber em `maxBytes`. Tenta WebP;
 * se o navegador devolver outro tipo (Safari → PNG), usa PNG quando
 * `preserveAlpha` (logo) ou JPEG quando não (banner). Devolve o
 * menor resultado se nenhum passo couber — quem chama valida e
 * mostra o erro só nesse caso extremo.
 */
export async function encodeCanvasToLimit(
  source: HTMLCanvasElement,
  options: { baseName: string; maxBytes?: number; preserveAlpha?: boolean },
): Promise<File> {
  const maxBytes = options.maxBytes ?? OPTIMIZED_IMAGE_MAX_BYTES;
  const preserveAlpha = options.preserveAlpha ?? false;
  let smallest: Blob | null = null;

  for (const step of ENCODE_STEPS) {
    const width = Math.max(1, Math.round(source.width * step.scale));
    const height = Math.max(1, Math.round(source.height * step.scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Não foi possível otimizar a imagem neste navegador.");
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    if (!preserveAlpha) {
      // JPEG não tem alpha: fundo branco explícito em vez de preto.
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);
    }
    context.drawImage(source, 0, 0, width, height);

    let blob = await canvasToBlob(canvas, "image/webp", step.quality);
    if (blob.type !== "image/webp") {
      // Sem WebP neste navegador (Safari/iOS): PNG preserva o alpha da
      // logo; banner vai de JPEG, bem menor que PNG fotográfico.
      blob = preserveAlpha
        ? blob.type === "image/png"
          ? blob
          : await canvasToBlob(canvas, "image/png", 1)
        : await canvasToBlob(canvas, "image/jpeg", step.quality);
    }
    if (!smallest || blob.size < smallest.size) smallest = blob;
    if (blob.size <= maxBytes) break;
  }

  const blob = smallest as Blob;
  const extension = EXTENSION_BY_MIME[blob.type] ?? "png";
  return new File([blob], `${options.baseName}.${extension}`, {
    type: blob.type || "image/png",
    lastModified: Date.now(),
  });
}

async function optimizeImage(
  file: File,
  maxWidth: number,
  maxHeight: number,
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
  const objectUrl = (image as { __objectUrl?: string }).__objectUrl;
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  const baseName = file.name.replace(/\.[^.]+$/, "") || fallbackName;
  const optimized = await encodeCanvasToLimit(canvas, {
    baseName,
    preserveAlpha: trimTransparent,
  });
  // Original já cabia e a otimização inflou mesmo reduzindo: fica o
  // original (tipo permitido e ≤ limite), nunca um arquivo maior.
  if (
    file.size <= OPTIMIZED_IMAGE_MAX_BYTES &&
    optimized.size > file.size &&
    ["image/png", "image/jpeg", "image/webp"].includes(file.type)
  ) {
    return file;
  }
  return optimized;
}

/** Banner de campanha / patrocinador: teto 1600×900, resultado ≤ 500 KB. */
export async function optimizeBanner(file: File) {
  return optimizeImage(file, BANNER_MAX_WIDTH, BANNER_MAX_HEIGHT, "banner");
}

/** Logo (campanha, patrocinador, empresa, filial): teto 1200×1200, alpha preservado, resultado ≤ 500 KB. */
export async function optimizeLogo(file: File) {
  return optimizeImage(file, LOGO_MAX_WIDTH, LOGO_MAX_HEIGHT, "logo", true);
}
