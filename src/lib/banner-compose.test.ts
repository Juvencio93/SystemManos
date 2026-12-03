import { describe, expect, it } from "vitest";
import { chooseBrandAccent, wrapBannerText } from "./banner-compose";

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

describe("chooseBrandAccent", () => {
  it("pega a cor viva da logo e ignora branco e cinza", () => {
    const pixels: number[] = [];
    for (let i = 0; i < 40; i++) pixels.push(245, 180, 20, 255);
    for (let i = 0; i < 80; i++) pixels.push(255, 255, 255, 255);
    for (let i = 0; i < 30; i++) pixels.push(120, 120, 120, 255);
    expect(chooseBrandAccent(pixels)).toBe("#f5b414");
  });

  it("sem cor viva, usa o ciano padrão", () => {
    const pixels: number[] = [];
    for (let i = 0; i < 50; i++) pixels.push(255, 255, 255, 255);
    expect(chooseBrandAccent(pixels)).toBe("#22d3ee");
  });
});
