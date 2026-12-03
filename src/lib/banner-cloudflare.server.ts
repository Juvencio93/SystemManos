import { DESCRIBE_CLOUDFLARE_MODEL } from "@/lib/banner-describe";

export type CloudflareSceneReference = {
  mimeType: string;
  bytes: Uint8Array;
};

export type CloudflareSceneResult =
  | { ok: true; data: string; mimeType: string }
  | { ok: false; kind: string; status?: number | undefined };

type CloudflareEnv = {
  CLOUDFLARE_ACCOUNT_ID?: string | undefined;
  CLOUDFLARE_WORKERS_AI_TOKEN?: string | undefined;
};

const MAX_REFERENCE_DIMENSION = 511;
const MAX_SCENE_BASE64_CHARS = 12_000_000;

export function cloudflareWorkersAiConfigured(
  env: CloudflareEnv = process.env,
): boolean {
  return Boolean(
    env.CLOUDFLARE_ACCOUNT_ID?.trim() &&
      /^[a-f0-9]{32}$/iu.test(env.CLOUDFLARE_ACCOUNT_ID.trim()) &&
      env.CLOUDFLARE_WORKERS_AI_TOKEN?.trim(),
  );
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function readUint24LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] ?? 0) |
    ((bytes[offset + 1] ?? 0) << 8) |
    ((bytes[offset + 2] ?? 0) << 16)
  );
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) * 0x1000000) +
    (((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0))
  );
}

/** Dimensões PNG/JPEG/WebP sem decodificar a imagem no servidor. */
export function imageDimensions(
  mimeType: string,
  bytes: Uint8Array,
): { width: number; height: number } | null {
  if (mimeType === "image/png" && bytes.length >= 24) {
    return { width: readUint32BE(bytes, 16), height: readUint32BE(bytes, 20) };
  }

  if (mimeType === "image/jpeg" && bytes.length >= 4) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = bytes[offset + 1] ?? 0;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const segmentLength = readUint16BE(bytes, offset + 2);
      if (segmentLength < 2) return null;
      const isStartOfFrame =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isStartOfFrame) {
        return {
          height: readUint16BE(bytes, offset + 5),
          width: readUint16BE(bytes, offset + 7),
        };
      }
      offset += 2 + segmentLength;
    }
    return null;
  }

  if (
    mimeType === "image/webp" &&
    bytes.length >= 30 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  ) {
    const chunk = String.fromCharCode(...bytes.slice(12, 16));
    if (chunk === "VP8X") {
      return {
        width: readUint24LE(bytes, 24) + 1,
        height: readUint24LE(bytes, 27) + 1,
      };
    }
    if (chunk === "VP8L" && bytes[20] === 0x2f) {
      const bits =
        (bytes[21] ?? 0) |
        ((bytes[22] ?? 0) << 8) |
        ((bytes[23] ?? 0) << 16) |
        ((bytes[24] ?? 0) << 24);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1,
      };
    }
    if (chunk === "VP8 " && bytes.length >= 30) {
      return {
        width: readUint16LE(bytes, 26) & 0x3fff,
        height: readUint16LE(bytes, 28) & 0x3fff,
      };
    }
  }

  return null;
}

function sceneMimeType(base64: string): string | null {
  let bytes: Buffer;
  try {
    bytes = Buffer.from(base64.slice(0, 64), "base64");
  } catch {
    return null;
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

/**
 * Gera somente a cena 1280×720 na Cloudflare. Texto, preço e logo não
 * entram neste prompt; a composição final é feita pelo sistema.
 */
export async function generateCloudflareScene(input: {
  prompt: string;
  references: readonly CloudflareSceneReference[];
  env?: CloudflareEnv;
  fetchImpl?: typeof fetch;
}): Promise<CloudflareSceneResult> {
  const env = input.env ?? process.env;
  if (!cloudflareWorkersAiConfigured(env)) {
    return { ok: false, kind: "missing_cloudflare_config" };
  }

  const references = input.references.slice(0, 4);
  for (const reference of references) {
    const dimensions = imageDimensions(reference.mimeType, reference.bytes);
    if (
      dimensions &&
      (dimensions.width > MAX_REFERENCE_DIMENSION ||
        dimensions.height > MAX_REFERENCE_DIMENSION)
    ) {
      return { ok: false, kind: "cloudflare_reference_too_large" };
    }
  }

  const form = new FormData();
  form.append("prompt", input.prompt);
  form.append("width", "1280");
  form.append("height", "720");
  references.forEach((reference, index) => {
    const copy = reference.bytes.buffer.slice(
      reference.bytes.byteOffset,
      reference.bytes.byteOffset + reference.bytes.byteLength,
    ) as ArrayBuffer;
    form.append(
      `input_image_${index}`,
      new Blob([copy], { type: reference.mimeType }),
      `reference-${index}`,
    );
  });

  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? "";
  const token = env.CLOUDFLARE_WORKERS_AI_TOKEN?.trim() ?? "";
  const url =
    "https://api.cloudflare.com/client/v4/accounts/" +
    encodeURIComponent(accountId) +
    "/ai/run/" +
    DESCRIBE_CLOUDFLARE_MODEL;
  const authorization = "Bearer " + token;

  let response: Response;
  try {
    response = await (input.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers: { Authorization: authorization },
      body: form,
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    const timedOut =
      error instanceof Error && /abort|timeout/iu.test(error.name + error.message);
    return {
      ok: false,
      kind: timedOut ? "cloudflare_timeout" : "cloudflare_network",
    };
  }

  if (!response.ok) {
    return { ok: false, kind: "cloudflare_http", status: response.status };
  }

  let json: { result?: { image?: unknown }; image?: unknown };
  try {
    json = (await response.json()) as typeof json;
  } catch {
    return { ok: false, kind: "cloudflare_bad_response" };
  }

  const image = json.result?.image ?? json.image;
  if (
    typeof image !== "string" ||
    image.length < 100 ||
    image.length > MAX_SCENE_BASE64_CHARS ||
    !/^[A-Za-z0-9+/=\s]+$/u.test(image)
  ) {
    return { ok: false, kind: "cloudflare_no_image" };
  }

  const data = image.replace(/\s+/g, "");
  const mimeType = sceneMimeType(data);
  if (!mimeType) return { ok: false, kind: "cloudflare_bad_response" };
  return { ok: true, data, mimeType };
}
