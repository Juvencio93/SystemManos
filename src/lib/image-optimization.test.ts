import { describe, expect, it } from "vitest";

import { ENCODE_STEPS, OPTIMIZED_IMAGE_MAX_BYTES } from "./image-optimization";

describe("ENCODE_STEPS", () => {
  it("começa no teto com qualidade 0.8 e só reduz", () => {
    expect(ENCODE_STEPS[0]).toEqual({ scale: 1, quality: 0.8 });
    for (let i = 1; i < ENCODE_STEPS.length; i++) {
      const prev = ENCODE_STEPS[i - 1]!;
      const step = ENCODE_STEPS[i]!;
      expect(step.scale).toBeLessThanOrEqual(prev.scale);
      expect(step.quality).toBeLessThanOrEqual(prev.quality);
    }
  });

  it("último passo reduz o bastante para PNG detalhado caber em 500 KB", () => {
    // Logo oficial 1536×1024 (teto 1200×800) e banner 1600×900: no
    // último passo viram ~360×240 e ~480×270 — mesmo PNG fotográfico
    // detalhado fica abaixo de 500 KB nessas dimensões.
    const last = ENCODE_STEPS[ENCODE_STEPS.length - 1]!;
    expect(Math.round(1200 * last.scale)).toBeLessThanOrEqual(400);
    expect(Math.round(1600 * last.scale)).toBeLessThanOrEqual(500);
    expect(OPTIMIZED_IMAGE_MAX_BYTES).toBe(500 * 1024);
  });
});
