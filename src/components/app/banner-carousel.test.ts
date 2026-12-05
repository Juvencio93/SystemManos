import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";

import { BannerCarousel } from "./banner-carousel";

// Vídeo do banner do Boteco (4MB): na demonstração o slide de vídeo mostra
// SÓ a foto de capa — o .mp4 não é baixado no mockup (o download pesado
// atrasava o primeiro quadro e o banner parecia vídeo quebrado). No portal
// real o vídeo toca, com a foto de capa por baixo até o primeiro quadro.
const VIDEO_URL =
  "https://example.supabase.co/storage/v1/object/public/banners/56a83de7-video.mp4";
const POSTER_URL =
  "https://example.supabase.co/storage/v1/object/public/banners/56a83de7-video.jpg";
const IMAGE_URL =
  "https://example.supabase.co/storage/v1/object/public/banners/banner.webp";

describe("BannerCarousel em demonstração (demoMode)", () => {
  it("na demonstração o slide de vídeo é só a foto de capa (sem <video>, sem .mp4)", () => {
    const html = renderToString(
      createElement(BannerCarousel, {
        urls: [VIDEO_URL],
        alt: "Banner",
        demoMode: true,
      }),
    );
    expect(html).not.toContain("<video");
    expect(html).not.toContain(".mp4");
    expect(html).toContain(POSTER_URL);
  });

  it("na demonstração o slide de vídeo avança como imagem (sem travar no vídeo)", () => {
    const html = renderToString(
      createElement(BannerCarousel, {
        urls: [VIDEO_URL, IMAGE_URL],
        alt: "Banner",
        demoMode: true,
      }),
    );
    expect(html).not.toContain("<video");
    expect(html).toContain(POSTER_URL);
    expect(html).toContain(IMAGE_URL);
  });

  it("na demonstração o banner de imagem continua normal", () => {
    const html = renderToString(
      createElement(BannerCarousel, {
        urls: [IMAGE_URL],
        alt: "Banner",
        demoMode: true,
      }),
    );
    expect(html).toContain("<img");
    expect(html).toContain(IMAGE_URL);
  });
});

describe("BannerCarousel no portal real", () => {
  it("o vídeo é renderizado com a foto de capa por baixo (primeiro quadro rápido)", () => {
    const html = renderToString(
      createElement(BannerCarousel, { urls: [VIDEO_URL], alt: "Banner" }),
    );
    expect(html).toContain("<video");
    expect(html).toContain(VIDEO_URL);
    expect(html).toContain(POSTER_URL);
  });

  it("o banner de imagem continua normal", () => {
    const html = renderToString(
      createElement(BannerCarousel, { urls: [IMAGE_URL], alt: "Banner" }),
    );
    expect(html).toContain("<img");
    expect(html).toContain(IMAGE_URL);
  });
});

// Nota: o timeout de segurança do slide de vídeo (avança após ~4s se o vídeo
// continuar pausado, e o teto absoluto de ~15s) vive num useEffect e não é
// coberto por estes testes — efeitos não rodam em renderToString e o ambiente
// de teste aqui é node (sem DOM). Cobri-lo exigiria @testing-library/react +
// jsdom, que o projeto não tem.
