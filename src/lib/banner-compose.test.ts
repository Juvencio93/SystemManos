import { describe, expect, it } from "vitest";
import { wrapBannerText } from "./banner-compose";

describe("wrapBannerText", () => {
  it("quebra por palavras respeitando a largura medida", () => {
    const measure = (value: string) => value.length * 10;
    expect(wrapBannerText("Festival de cucas da casa", 120, measure)).toEqual([
      "Festival de",
      "cucas da",
      "casa",
    ]);
  });

  it("preserva acentos e preço exatos", () => {
    const measure = (value: string) => value.length;
    expect(wrapBannerText("PÃO DE QUEIJO", 20, measure)).toEqual([
      "PÃO DE QUEIJO",
    ]);
    expect(wrapBannerText("R$ 4,99", 20, measure)).toEqual(["R$ 4,99"]);
  });
});
