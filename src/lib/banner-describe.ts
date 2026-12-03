/**
 * Modo descrever do gerador de banners (substitui o chat).
 *
 * Funções puras, sem I/O, para o caminho novo: descrição livre vira
 * imagem gerada, com logo automática e fotos reais anexadas como
 * referências. Nada aqui toca rede, Storage ou banco — o servidor
 * (banner-describe.functions.ts) orquestra; aqui ficam as regras que
 * dá para testar sem provedor.
 */

/** A única frase de erro de API que o usuário vê. Nunca muda. */
export const DESCRIBE_GENERIC_ERROR = "Sistema indisponível no momento.";

/** Cota do produto: gerações de imagem por empresa por dia. */
export const DESCRIBE_QUOTA_LIMIT = 2;

/** Mensagem honesta de cota esgotada (não é erro de API). */
export const DESCRIBE_QUOTA_EXHAUSTED_MESSAGE =
  "Você já usou as 2 gerações de hoje. Volta amanhã para gerar de novo.";

/** Modelo de imagem: Nano Banana 2 Lite, 1K apenas. */
export const DESCRIBE_GEMINI_MODEL = "gemini-3.1-flash-lite-image";

/**
 * Modelo da Cloudflare usado só para a cena/fundo. Ele não escreve os
 * textos nem redesenha a logo: texto, preço e logo reais são compostos
 * pelo sistema por cima da cena, sem erro ortográfico do modelo.
 */
export const DESCRIBE_CLOUDFLARE_MODEL =
  "@cf/black-forest-labs/flux-2-klein-4b";

/** Referências por geração: logo + fotos anexadas (a API aceita até 14). */
export const DESCRIBE_MAX_ATTACHMENTS = 4;

/** Fotos guardadas por empresa (links, nunca bytes no banco). */
export const DESCRIBE_MAX_STORED_ATTACHMENTS = 10;

/** Teto de cada foto anexada após o redimensionamento no navegador. */
export const DESCRIBE_MAX_ATTACHMENT_CHARS = 2_000_000;

export type DescribeQuotaStatus = {
  used: number;
  limit: number;
  remaining: number;
  exhausted: boolean;
};

export function describeQuotaStatus(used: number): DescribeQuotaStatus {
  const safeUsed = Math.max(0, Math.floor(used));
  const remaining = Math.max(0, DESCRIBE_QUOTA_LIMIT - safeUsed);
  return {
    used: safeUsed,
    limit: DESCRIBE_QUOTA_LIMIT,
    remaining,
    exhausted: remaining <= 0,
  };
}

export type DescribeAttachmentInput = {
  mimeType: string;
  /** Tamanho do data URL em caracteres (base64). */
  sizeChars: number;
};

const DESCRIBE_ATTACHMENT_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

/** Validação server-side dos anexos (o cliente espelha estes tetos). */
export function validateDescribeAttachments(
  attachments: readonly DescribeAttachmentInput[],
): string[] {
  const errors: string[] = [];
  if (attachments.length > DESCRIBE_MAX_ATTACHMENTS) {
    errors.push(
      `No máximo ${DESCRIBE_MAX_ATTACHMENTS} fotos por geração.`,
    );
  }
  for (const attachment of attachments) {
    if (!DESCRIBE_ATTACHMENT_MIMES.has(attachment.mimeType)) {
      errors.push("Só valem fotos em PNG, JPEG ou WebP.");
    }
    if (attachment.sizeChars > DESCRIBE_MAX_ATTACHMENT_CHARS) {
      errors.push("Uma das fotos ficou grande demais para enviar.");
    }
  }
  return errors;
}

export type StoredDescribeAttachment = {
  id: string;
  createdAt: string;
};

/**
 * Limpeza das antigas: dada a lista ordenada da mais recente para a mais
 * antiga (já incluindo a nova), devolve os ids além do teto, para apagar
 * do banco e do Storage. Pura, para testar sem Supabase.
 */
export function describeAttachmentsToPrune(
  orderedNewestFirst: readonly StoredDescribeAttachment[],
): string[] {
  return orderedNewestFirst
    .slice(DESCRIBE_MAX_STORED_ATTACHMENTS)
    .map((row) => row.id);
}

/**
 * Rótulo interno de uma falha (log + alerta do ADM). Nunca vai para o
 * usuário e nunca carrega corpo de resposta, header ou chave.
 */
export function describeFailureLabel(kind: string, status?: number | undefined): string {
  if (kind === "missing_key") return "GEMINI_API_KEY ausente na Vercel";
  if (kind === "missing_cloudflare_config") {
    return "Cloudflare Workers AI não configurada na Vercel";
  }
  if (kind === "missing_providers") {
    return "Gemini e Cloudflare sem configuração na Vercel";
  }
  if (kind === "cloudflare_timeout") return "Cloudflare: timeout na cena";
  if (kind === "cloudflare_network") return "Cloudflare: falha de rede";
  if (kind === "cloudflare_no_image") return "Cloudflare respondeu sem cena";
  if (kind === "cloudflare_bad_response") return "Cloudflare: resposta inválida";
  if (kind === "cloudflare_reference_too_large") {
    return "Cloudflare: foto de referência acima de 511 px";
  }
  if (kind === "cloudflare_http") {
    return status !== undefined
      ? `Cloudflare: HTTP ${status}`
      : "Cloudflare: falha na cena";
  }
  if (kind === "gemini_timeout" || kind === "timeout") {
    return "Gemini: timeout na chamada de imagem";
  }
  if (kind === "gemini_network" || kind === "network") {
    return "Gemini: falha de rede";
  }
  if (kind === "gemini_no_image" || kind === "no_image") {
    return "Gemini respondeu sem imagem";
  }
  if (kind === "gemini_bad_response" || kind === "bad_response") {
    return "Gemini: resposta inválida";
  }
  if (kind === "gemini_http" || kind === "http") {
    return status !== undefined ? `Gemini: HTTP ${status}` : "Gemini: falha na imagem";
  }
  if (kind === "validation") return "prompt reprovado pelos validadores";
  if (kind === "debit") return "falha ao registrar a geração na cota";
  if (status !== undefined) return `API de imagem: HTTP ${status}`;
  return `falha na geração (${kind})`;
}

export type DescribePromptParts = {
  /** Descrição corrigida e organizada, para mostrar ao usuário. */
  summary: string;
  /** Prompt técnico enviado ao modelo de imagem. */
  imagePrompt: string;
};

/**
 * O construtor de prompt devolve duas partes numa só resposta:
 * "RESUMO: ..." (uma ou duas frases) e "PROMPT: ..." (o resto).
 * Sem as duas marcas, usa o texto todo como prompt e o resumo vira a
 * descrição original aparada — nunca bloqueia a geração por formato.
 */
export function splitDescribePromptParts(
  raw: string,
  fallbackSummary: string,
): DescribePromptParts {
  const text = raw
    .replace(/```[a-z]*\s*/gi, "")
    .replace(/```/g, "")
    .trim();
  const promptMark = text.search(/^PROMPT:\s*/m);
  const summaryMark = text.search(/^RESUMO:\s*/m);
  if (summaryMark >= 0 && promptMark > summaryMark) {
    const summary = text
      .slice(summaryMark + "RESUMO:".length, promptMark)
      .replace(/\s+/g, " ")
      .trim();
    const imagePrompt = text.slice(promptMark + "PROMPT:".length).trim();
    if (summary && imagePrompt) return { summary, imagePrompt };
  }
  if (promptMark >= 0) {
    const imagePrompt = text.slice(promptMark + "PROMPT:".length).trim();
    if (imagePrompt) {
      return { summary: fallbackSummary, imagePrompt };
    }
  }
  return { summary: fallbackSummary, imagePrompt: text };
}

export type DescribeOverlayKind = "headline" | "price" | "detail";

export type DescribeOverlayText = {
  text: string;
  kind: DescribeOverlayKind;
};

function normalizeOverlayText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function overlayTextKey(text: string): string {
  return normalizeOverlayText(text)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function isPriceOverlayText(text: string): boolean {
  return /(?:R\$\s*\d|\bGR[ÁA]TIS\b)/iu.test(text);
}

/**
 * Extrai os textos exatos que o construtor colocou entre aspas. Esses
 * textos já passaram pelos validadores comerciais; no caminho Cloudflare
 * eles NÃO vão para o modelo de imagem, e sim para a composição final.
 * O fallback só completa título/preço quando o prompt não trouxe aspas.
 */
export function extractDescribeOverlayTexts(
  imagePrompt: string,
  fallback: readonly string[] = [],
): DescribeOverlayText[] {
  const quoted = [...imagePrompt.matchAll(/["“«]([^"”»]{2,60})["”»]/g)]
    .map((match) => normalizeOverlayText(match[1] ?? ""))
    .filter(
      (text) =>
        text.length >= 2 &&
        text.length <= 60 &&
        !/https?:\/\/|www\./iu.test(text),
    );

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const text of quoted) {
    const key = overlayTextKey(text);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(text);
  }

  const fallbackTexts = fallback
    .map(normalizeOverlayText)
    .filter((text) => text.length >= 2 && text.length <= 60);
  const fallbackHeadline = fallbackTexts.find(
    (text) => !isPriceOverlayText(text),
  );
  if (fallbackHeadline) {
    const fallbackKey = overlayTextKey(fallbackHeadline);
    const alreadyPresent = unique.some((text) => {
      const key = overlayTextKey(text);
      return key.includes(fallbackKey) || fallbackKey.includes(key);
    });
    if (!alreadyPresent) unique.unshift(fallbackHeadline);
  }
  const fallbackPrice = fallbackTexts.find(isPriceOverlayText);
  if (fallbackPrice) {
    const fallbackKey = overlayTextKey(fallbackPrice);
    const quotedPriceIndex = unique.findIndex(isPriceOverlayText);
    if (quotedPriceIndex < 0) {
      unique.push(fallbackPrice);
    } else if (overlayTextKey(unique[quotedPriceIndex] ?? "") !== fallbackKey) {
      // Preço confirmado vence qualquer preço divergente entre aspas.
      unique[quotedPriceIndex] = fallbackPrice;
    }
  }

  const headline = unique.find((text) => !isPriceOverlayText(text));
  const price = unique.find(isPriceOverlayText);
  const details = unique.filter((text) => text !== headline && text !== price);
  const ordered = [
    ...(headline ? [{ text: headline, kind: "headline" as const }] : []),
    ...(price ? [{ text: price, kind: "price" as const }] : []),
    ...details.map((text) => ({ text, kind: "detail" as const })),
  ];
  return ordered.slice(0, 4);
}

/**
 * Transforma o prompt completo em prompt de cena para a Cloudflare:
 * remove textos entre aspas e frases sobre texto/logo/preço, e pede uma
 * área limpa à esquerda para a composição exata do sistema.
 */
export function buildDescribeScenePrompt(
  imagePrompt: string,
  fallbackScene: string,
  companyName?: string | null,
  product?: string | null,
): string {
  const withoutQuoted = imagePrompt.replace(/["“«][^"”»]{1,80}["”»]/g, " ");
  const forbidden =
    /\b(texto|textos|letreiro|logo|logotipo|preço|preco|valor|escrito|escrita|tipografia|chamada|frase|título|titulo|headline|overlay|marca d['’]água|watermark)\b|R\$/iu;
  const sentences = withoutQuoted
    .split(/(?<=[.!?])\s+|\n+|;\s*/u)
    .map((sentence) => normalizeOverlayText(sentence))
    .filter((sentence) => sentence.length >= 12 && !forbidden.test(sentence));

  let scene = sentences.join(" ");
  const cleanCompanyName = companyName?.trim();
  if (cleanCompanyName) {
    scene = scene.split(cleanCompanyName).join("a empresa");
  }
  if (scene.length < 24) scene = normalizeOverlayText(fallbackScene);

  const cleanProduct = product?.trim();
  return [
    scene,
    cleanProduct
      ? `Produto principal obrigatório, grande, bem visível e em primeiro plano ocupando a metade direita da imagem: ${cleanProduct}. A cena precisa mostrar esse produto de verdade, servido e apetitoso quando for comida.`
      : "",
    "Fotografia publicitária horizontal 16:9, produto principal à direita e lado esquerdo limpo, com espaço livre para composição posterior.",
    "Use as fotos de referência só para a aparência do produto. Não reproduza nenhuma logo, brasão, marca, letreiro ou texto que apareça nas referências.",
    "Absolutely no text, letters, numbers, words, signs, labels, logos, brand marks or watermark anywhere in the image.",
  ]
    .filter(Boolean)
    .join(" ");
}

export type BannerArtConceptId = "close" | "lifestyle" | "editorial";

export type BannerArtDirection = {
  id: BannerArtConceptId;
  label: string;
  direction: string;
};

/**
 * Direção de arte das 3 opções. Cada conceito muda câmera, luz, fundo e
 * composição de verdade — não é a mesma foto com outra cor. Os fatos do
 * pedido são os mesmos nas três; o que muda é a fotografia.
 */
export function buildDescribeArtDirections(input: {
  product: string;
  genericScene: string;
}): BannerArtDirection[] {
  const product = normalizeOverlayText(input.product) || "produto principal";
  const scene = normalizeOverlayText(input.genericScene);
  return [
    {
      id: "close",
      label: "Close-up",
      direction:
        `Direção de arte CLOSE-UP DRAMÁTICO: fotografia publicitária macro de ${product}, ` +
        "ângulo de 45 graus, produto enorme ocupando a metade direita, textura e detalhes bem visíveis, " +
        "vapor ou brilho apetitoso quando for comida, luz lateral dramática, fundo escuro e desfocado, " +
        "profundidade de campo curta, cores ricas e contraste alto. Lado esquerdo mais escuro e limpo para o texto.",
    },
    {
      id: "lifestyle",
      label: "Clima do lugar",
      direction:
        `Direção de arte LIFESTYLE: ${product} servido e em destaque no centro-direita, ` +
        `em ${scene}, mesa posta com capricho, luz natural quente de janela, ambiente acolhedor desfocado ao fundo, ` +
        "sensação de momento real e convidativo, fotografia editorial de revista. Parte inferior mais limpa para o texto.",
    },
    {
      id: "editorial",
      label: "Editorial",
      direction:
        `Direção de arte EDITORIAL DE ESTÚDIO: ${product} em primeiro plano à direita sobre superfície limpa, ` +
        "fundo de cor sólida elegante com degradê suave, ingredientes ou elementos do produto arranjados ao redor com capricho, " +
        "luz de estúdio suave e profissional, sombras delicadas, composição minimalista premium. Lado esquerdo livre para o texto.",
    },
  ];
}

export type DescribeFallbackFacts = {
  items: readonly string[];
  pricedItems?:
    | readonly { item: string; price: number; unit?: string | undefined }[]
    | undefined;
  price?: number | undefined;
  priceUnit?: string | undefined;
  commercialCopy?: string | undefined;
  validity?: string | undefined;
  weekday?: string | undefined;
  weekdays?: readonly string[] | undefined;
  time?: string | undefined;
  subject?: string | undefined;
  recurrence?: "NONE" | "WEEKLY" | undefined;
};

function truncateOverlayText(text: string, maxLength = 40): string {
  const clean = normalizeOverlayText(text).replace(/["“”«»]/g, "");
  if (clean.length <= maxLength) return clean;
  const cut = clean.slice(0, maxLength + 1);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 12 ? cut.slice(0, lastSpace) : clean.slice(0, maxLength)).trim();
}

function formatFallbackPrice(price: number, unit?: string | undefined): string {
  const value = `R$ ${price.toFixed(2).replace(".", ",")}`;
  return unit ? `${value}/${unit}` : value;
}

/**
 * Prompt determinístico de reserva. Se o construtor de texto insistir numa
 * frase reprovada pelos validadores (ex.: alegar o ambiente real da empresa),
 * a geração não morre: monta-se um prompt simples só com fatos confirmados,
 * cenário genérico do segmento e textos exatos. O chamador valida este
 * prompt com os mesmos validadores antes de usar.
 */
export function buildDescribeFallbackPrompt(input: {
  description: string;
  genericScene: string;
  hasLogo: boolean;
  facts: DescribeFallbackFacts;
}): string {
  const { facts } = input;
  const headlineSource =
    facts.subject?.trim() ||
    facts.items.filter(Boolean).join(" + ") ||
    input.description;
  const headline = truncateOverlayText(headlineSource);
  const texts: string[] = [];
  const addText = (text: string | undefined) => {
    const clean = text ? normalizeOverlayText(text).replace(/["“”«»]/g, "") : "";
    if (!clean || clean.length > 40) return;
    if (!texts.some((existing) => overlayTextKey(existing) === overlayTextKey(clean))) {
      texts.push(clean);
    }
  };

  addText(headline);
  if (facts.pricedItems?.length) {
    for (const priced of facts.pricedItems) {
      addText(
        priced.price > 0
          ? `${priced.item} ${formatFallbackPrice(priced.price, priced.unit)}`
          : `${priced.item} ${facts.commercialCopy ?? "grátis"}`,
      );
    }
  } else if (facts.price !== undefined && facts.price > 0) {
    addText(formatFallbackPrice(facts.price, facts.priceUnit));
  } else if (facts.commercialCopy) {
    addText(facts.commercialCopy);
  }

  const weekdays = facts.weekdays?.length
    ? [...facts.weekdays]
    : facts.weekday
      ? [facts.weekday]
      : [];
  const temporalParts = [
    facts.validity,
    weekdays.length
      ? `${facts.recurrence === "WEEKLY" ? "Toda " : ""}${weekdays.join(" e ")}`
      : undefined,
    facts.time ? `Às ${facts.time}` : undefined,
  ].filter((part): part is string => Boolean(part?.trim()));
  if (temporalParts.length) addText(temporalParts.join(" · "));

  const product = truncateOverlayText(
    facts.items.filter(Boolean).join(", ") || headlineSource,
    90,
  );
  const quotedTexts = texts.slice(0, 4).map((text) => `"${text}"`).join(", ");
  return [
    `Fotografia publicitária horizontal 16:9 de ${product}, em ${normalizeOverlayText(input.genericScene)}.`,
    "Produto em destaque à direita, lado esquerdo limpo e leitura fácil.",
    quotedTexts ? `Textos exatos do banner: ${quotedTexts}.` : "",
    input.hasLogo
      ? "Use a logo oficial anexada como referência, fiel e sem redesenhar, ocupando no máximo 12% da peça."
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** Dia de hoje em America/Sao_Paulo (sem horário de verão desde 2019). */
export function todaySaoPaulo(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Início do dia de hoje em SP, como ISO com offset fixo -03:00. */
export function todayStartSaoPauloIso(now: Date = new Date()): string {
  return `${todaySaoPaulo(now)}T00:00:00-03:00`;
}
