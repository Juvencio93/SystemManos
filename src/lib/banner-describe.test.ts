import { describe, expect, it } from "vitest";
import {
  buildDescribeArtDirections,
  buildDescribeFallbackPrompt,
  buildDescribeScenePrompt,
  DESCRIBE_GENERIC_ERROR,
  DESCRIBE_MAX_ATTACHMENTS,
  DESCRIBE_MAX_STORED_ATTACHMENTS,
  DESCRIBE_QUOTA_LIMIT,
  describeAttachmentsToPrune,
  describeFailureLabel,
  describeQuotaStatus,
  extractDescribeOverlayTexts,
  splitDescribePromptParts,
  todaySaoPaulo,
  todayStartSaoPauloIso,
  validateDescribeAttachments,
} from "./banner-describe";
import {
  createVisualSceneContract,
  validatePromptCommercialCopy,
  validatePromptLogoReference,
  validatePromptNoRegistryData,
  validatePromptOfferTexts,
  validatePromptTemporalFacts,
  validatePromptTextQuality,
  validatePromptVisualGrounding,
  type RequiredOfferFacts,
} from "./banner-brief";

describe("describeQuotaStatus", () => {
  it("mostra 2 de 2 no início do dia", () => {
    expect(describeQuotaStatus(0)).toEqual({
      used: 0,
      limit: DESCRIBE_QUOTA_LIMIT,
      remaining: 2,
      exhausted: false,
    });
  });

  it("esgota no segundo uso", () => {
    expect(describeQuotaStatus(2).exhausted).toBe(true);
    expect(describeQuotaStatus(2).remaining).toBe(0);
  });

  it("nunca fica negativo", () => {
    expect(describeQuotaStatus(99).remaining).toBe(0);
    expect(describeQuotaStatus(-3).used).toBe(0);
  });
});

describe("validateDescribeAttachments", () => {
  it("aceita até 4 fotos válidas", () => {
    expect(
      validateDescribeAttachments([
        { mimeType: "image/jpeg", sizeChars: 500_000 },
        { mimeType: "image/png", sizeChars: 800_000 },
      ]),
    ).toEqual([]);
  });

  it("barra a 5ª foto", () => {
    const five = Array.from({ length: DESCRIBE_MAX_ATTACHMENTS + 1 }, () => ({
      mimeType: "image/jpeg",
      sizeChars: 100,
    }));
    expect(validateDescribeAttachments(five).length).toBeGreaterThan(0);
  });

  it("barra mime fora de foto e arquivo grande", () => {
    expect(
      validateDescribeAttachments([{ mimeType: "application/pdf", sizeChars: 100 }])
        .length,
    ).toBeGreaterThan(0);
    expect(
      validateDescribeAttachments([
        { mimeType: "image/jpeg", sizeChars: 9_999_999 },
      ]).length,
    ).toBeGreaterThan(0);
  });
});

describe("describeAttachmentsToPrune", () => {
  it("mantém as 10 mais recentes e lista o resto", () => {
    const rows = Array.from({ length: DESCRIBE_MAX_STORED_ATTACHMENTS + 3 }, (_, i) => ({
      id: `id-${i}`,
      createdAt: `2026-10-26T0${i}:00:00Z`,
    }));
    expect(describeAttachmentsToPrune(rows)).toEqual(["id-10", "id-11", "id-12"]);
  });

  it("não poda abaixo do teto", () => {
    expect(describeAttachmentsToPrune([{ id: "a", createdAt: "" }])).toEqual([]);
  });
});

describe("describeFailureLabel", () => {
  it("nunca expõe detalhe de provedor ao usuário", () => {
    expect(DESCRIBE_GENERIC_ERROR).not.toMatch(/gemini|crédit|429|chave/i);
  });

  it("rotula sem corpo de erro", () => {
    expect(describeFailureLabel("missing_key")).toMatch(/GEMINI_API_KEY/);
    expect(describeFailureLabel("http", 429)).toBe("Gemini: HTTP 429");
    expect(describeFailureLabel("cloudflare_http", 429)).toBe(
      "Cloudflare: HTTP 429",
    );
    expect(describeFailureLabel("timeout")).toMatch(/timeout/);
  });
});

describe("splitDescribePromptParts", () => {
  it("separa RESUMO e PROMPT", () => {
    const parts = splitDescribePromptParts(
      "RESUMO: Festival de cucas toda quinta-feira por R$ 14,99.\nPROMPT: Foto publicitária de cucas \"FESTIVAL DE CUCAS\" \"R$ 14,99\".",
      "Festival de cucas",
    );
    expect(parts.summary).toContain("quinta-feira");
    expect(parts.imagePrompt).toContain("FESTIVAL DE CUCAS");
  });

  it("sem marcas, usa o texto todo como prompt", () => {
    const parts = splitDescribePromptParts("Foto de cucas.", "Festival");
    expect(parts.imagePrompt).toBe("Foto de cucas.");
    expect(parts.summary).toBe("Festival");
  });
});

describe("todaySaoPaulo", () => {
  it("usa o dia de São Paulo, não o UTC", () => {
    // 2026-10-27 01:00 UTC ainda é 2026-10-26 22:00 em SP.
    expect(todaySaoPaulo(new Date("2026-10-27T01:00:00Z"))).toBe("2026-10-26");
    expect(todayStartSaoPauloIso(new Date("2026-10-27T01:00:00Z"))).toBe(
      "2026-10-26T00:00:00-03:00",
    );
  });
});


describe("extractDescribeOverlayTexts", () => {
  it("extrai textos exatos e ordena título, preço e detalhe", () => {
    expect(
      extractDescribeOverlayTexts(
        'Foto de pão de queijo com os textos "R$ 4,99", "PÃO DE QUEIJO" e "Só hoje".',
      ),
    ).toEqual([
      { text: "PÃO DE QUEIJO", kind: "headline" },
      { text: "R$ 4,99", kind: "price" },
      { text: "Só hoje", kind: "detail" },
    ]);
  });

  it("completa título e preço pelo fallback sem duplicar", () => {
    expect(
      extractDescribeOverlayTexts('Foto com o texto "Só hoje".', [
        "Festival de cucas",
        "R$ 14,99",
      ]),
    ).toEqual([
      { text: "Festival de cucas", kind: "headline" },
      { text: "R$ 14,99", kind: "price" },
      { text: "Só hoje", kind: "detail" },
    ]);
  });
});

describe("buildDescribeScenePrompt", () => {
  it("remove texto, preço, logo e nome da empresa da cena", () => {
    const scene = buildDescribeScenePrompt(
      'Fotografia de cucas douradas em uma padaria acolhedora. Mostrar "FESTIVAL DE CUCAS" e "R$ 14,99" em letras grandes. Usar a logo oficial da Padaria Central no canto.',
      "padaria genérica",
      "Padaria Central",
    );
    expect(scene).toContain("cucas douradas");
    expect(scene).not.toContain("FESTIVAL DE CUCAS");
    expect(scene).not.toContain("R$ 14,99");
    expect(scene).not.toContain("Padaria Central");
    expect(scene).toContain("Absolutely no text");
  });
});

describe("buildDescribeFallbackPrompt", () => {
  it("monta prompt seguro quando o construtor alega o ambiente da empresa", () => {
    const facts: RequiredOfferFacts = {
      items: ["Arroz Carreteiro"],
      subject: "Arroz Carreteiro",
      commercialCopy: "por conta da casa",
      price: 0,
      hasLogo: true,
      scope: "confirmed",
    };
    const prompt = buildDescribeFallbackPrompt({
      description: "Arroz Carreteiro por conta da casa",
      genericScene:
        "salão genérico e acolhedor de restaurante (mesas postas, luz quente)",
      hasLogo: true,
      facts,
    });

    expect(prompt).toContain('"Arroz Carreteiro"');
    expect(prompt).toContain('"por conta da casa"');
    expect(prompt).not.toContain("Boteco do Barao");
    expect([
      ...validatePromptVisualGrounding(
        prompt,
        createVisualSceneContract("UNCONFIRMED"),
        "Boteco do Barao",
      ),
      ...validatePromptNoRegistryData(prompt),
      ...validatePromptCommercialCopy(prompt, facts),
      ...validatePromptOfferTexts(prompt, facts),
      ...validatePromptTemporalFacts(prompt, facts),
      ...validatePromptTextQuality(prompt),
      ...validatePromptLogoReference([prompt], true),
    ]).toEqual([]);
  });
});

describe("correções do teste do Boteco", () => {
  it("não soma GRÁTIS quando a expressão é 'por conta da casa'", () => {
    expect(
      extractDescribeOverlayTexts(
        'Foto com os textos "Arroz Carreteiro" e "por conta da casa".',
        ["Arroz Carreteiro", "por conta da casa"],
      ),
    ).toEqual([
      { text: "Arroz Carreteiro", kind: "headline" },
      { text: "por conta da casa", kind: "detail" },
    ]);
  });

  it("cena exige o produto visível e proíbe reproduzir logo da referência", () => {
    const scene = buildDescribeScenePrompt(
      "Fotografia em salão genérico de restaurante.",
      "salão genérico de restaurante",
      "Boteco do Barao",
      "Arroz Carreteiro",
    );
    expect(scene).toContain("Produto principal obrigatório");
    expect(scene).toContain("Arroz Carreteiro");
    expect(scene).toContain("Não reproduza nenhuma logo");
  });
});

describe("buildDescribeArtDirections", () => {
  it("gera 3 conceitos distintos com o mesmo produto", () => {
    const directions = buildDescribeArtDirections({
      product: "Arroz Carreteiro",
      genericScene: "salão genérico de restaurante",
    });
    expect(directions.map((d) => d.id)).toEqual(["close", "lifestyle", "editorial"]);
    expect(new Set(directions.map((d) => d.direction)).size).toBe(3);
    for (const direction of directions) {
      expect(direction.direction).toContain("Arroz Carreteiro");
    }
  });
});
