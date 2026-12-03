import { describe, expect, it, vi } from "vitest";
import {
  cloudflareWorkersAiConfigured,
  generateCloudflareScene,
  imageDimensions,
} from "./banner-cloudflare.server";

const env = {
  CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
  CLOUDFLARE_WORKERS_AI_TOKEN: "test-token",
};

function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

describe("cloudflareWorkersAiConfigured", () => {
  it("exige account id válido e token", () => {
    expect(cloudflareWorkersAiConfigured(env)).toBe(true);
    expect(cloudflareWorkersAiConfigured({})).toBe(false);
    expect(
      cloudflareWorkersAiConfigured({
        CLOUDFLARE_ACCOUNT_ID: "invalido",
        CLOUDFLARE_WORKERS_AI_TOKEN: "x",
      }),
    ).toBe(false);
  });
});

describe("imageDimensions", () => {
  it("lê dimensões PNG sem decodificar", () => {
    expect(imageDimensions("image/png", pngHeader(511, 320))).toEqual({
      width: 511,
      height: 320,
    });
  });
});

describe("generateCloudflareScene", () => {
  it("envia cena 1280x720 e referências em multipart", async () => {
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.alloc(160, 1),
    ]).toString("base64");
    const fetchImpl = vi.fn(async () =>
      Response.json({ success: true, result: { image: jpeg } }),
    );

    const result = await generateCloudflareScene({
      prompt: "cena sem texto",
      references: [{ mimeType: "image/png", bytes: pngHeader(511, 511) }],
      env,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result).toEqual({ ok: true, data: jpeg, mimeType: "image/jpeg" });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toContain("/ai/run/@cf/black-forest-labs/flux-2-klein-4b");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Authorization"]).toBe(
      "Bearer " + "test-token",
    );
    const form = init.body as FormData;
    expect(form.get("prompt")).toBe("cena sem texto");
    expect(form.get("width")).toBe("1280");
    expect(form.get("height")).toBe("720");
    expect(form.get("input_image_0")).toBeInstanceOf(Blob);
  });

  it("não chama a API com referência acima de 511 px", async () => {
    const fetchImpl = vi.fn();
    const result = await generateCloudflareScene({
      prompt: "cena",
      references: [{ mimeType: "image/png", bytes: pngHeader(512, 512) }],
      env,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({
      ok: false,
      kind: "cloudflare_reference_too_large",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("retorna só o status em falha HTTP", async () => {
    const fetchImpl = vi.fn(async () => new Response("erro", { status: 429 }));
    const result = await generateCloudflareScene({
      prompt: "cena",
      references: [],
      env,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ ok: false, kind: "cloudflare_http", status: 429 });
  });
});
