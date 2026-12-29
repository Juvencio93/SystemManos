import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";

/**
 * Geocodificação de município para o radar/mapa de RBs.
 *
 * Revisão Gemini + DeepSeek (28/12/2026): nunca geocodificar no
 * navegador nem no polling. Quem fala com o provedor externo é esta
 * server function, com cache persistente (tabela geocode_cache, RLS
 * fechada — só service_role), rate limit de 1 req/s e minimização:
 * só cidade + UF vão para o provedor, nunca endereço completo.
 * Se a tabela ainda não existir (migration pendente), cai para cache
 * em memória da instância — o radar não quebra nem esconde RB.
 */

export interface CityLocation {
  key: string;
  latitude: number;
  longitude: number;
  source: "geocode_cache" | "city_fallback";
}

const inputSchema = z.object({
  cities: z
    .array(
      z.object({
        city: z.string().trim().min(1).max(120),
        state: z.string().trim().max(2).nullable().optional(),
      }),
    )
    .max(100),
});

function normalize(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("pt-BR")
    .replace(/\s*[-,/].*$/, "")
    .trim();
}

export function cityLocationKey(city?: string | null, state?: string | null) {
  if (!city) return null;
  return `${normalize(city)}|${(state ?? "").trim().toUpperCase()}`;
}

// Cache em memória: segunda linha de defesa contra chamadas repetidas
// (a primeira é a tabela). Negativo também entra, com validade curta.
const memoryCache = new Map<string, { point: [number, number] | null; at: number }>();
const MEMORY_TTL_MS = 24 * 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 60 * 60 * 1000;
let lastExternalCallAt = 0;

async function waitRateLimit() {
  const wait = lastExternalCallAt + 1100 - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastExternalCallAt = Date.now();
}

async function geocodeCity(city: string, state?: string | null): Promise<[number, number] | null> {
  const query = [city, state, "Brasil"].filter(Boolean).join(", ");
  const url =
    "https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=br&q=" +
    encodeURIComponent(query);
  await waitRateLimit();
  const response = await fetch(url, {
    headers: {
      "User-Agent": "ManosTechSystem/1.0 (radar de RBs; contato via manostech-system.com.br)",
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) return null;
  const data = (await response.json()) as Array<{ lat?: string; lon?: string }>;
  const latitude = Number(data[0]?.lat);
  const longitude = Number(data[0]?.lon);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  return [latitude, longitude];
}

export const resolveCityLocations = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data) => inputSchema.parse(data))
  .handler(async ({ data }): Promise<{ locations: CityLocation[] }> => {
    const wanted = new Map<string, { city: string; state: string | null }>();
    for (const item of data.cities) {
      const key = cityLocationKey(item.city, item.state);
      if (key && !wanted.has(key)) wanted.set(key, { city: item.city, state: item.state ?? null });
    }
    if (!wanted.size) return { locations: [] };

    const locations: CityLocation[] = [];
    const missing: string[] = [];

    for (const key of wanted.keys()) {
      const cached = memoryCache.get(key);
      if (cached && Date.now() - cached.at < (cached.point ? MEMORY_TTL_MS : NEGATIVE_TTL_MS)) {
        if (cached.point) {
          locations.push({
            key,
            latitude: cached.point[0],
            longitude: cached.point[1],
            source: "geocode_cache",
          });
        }
      } else {
        missing.push(key);
      }
    }
    if (!missing.length) return { locations };

    // Cache persistente (service_role). Falha aqui nunca quebra o radar:
    // sem tabela/migration, segue só com memória + provedor.
    let admin: any = null;
    try {
      const mod = await import("@/integrations/supabase/client.server");
      admin = (mod as any).supabaseAdmin;
    } catch {
      admin = null;
    }

    const stillMissing: string[] = [];
    if (admin) {
      try {
        const { data: rows, error } = await admin
          .from("geocode_cache")
          .select("cache_key,latitude,longitude,status")
          .in("cache_key", missing);
        if (error) throw error;
        const byKey = new Map((rows ?? []).map((row: any) => [row.cache_key, row]));
        for (const key of missing) {
          const row: any = byKey.get(key);
          if (row?.status === "ok" && row.latitude != null && row.longitude != null) {
            const point: [number, number] = [Number(row.latitude), Number(row.longitude)];
            memoryCache.set(key, { point, at: Date.now() });
            locations.push({ key, latitude: point[0], longitude: point[1], source: "geocode_cache" });
          } else if (row?.status === "not_found") {
            memoryCache.set(key, { point: null, at: Date.now() });
          } else {
            stillMissing.push(key);
          }
        }
      } catch {
        stillMissing.push(...missing);
      }
    } else {
      stillMissing.push(...missing);
    }

    for (const key of stillMissing) {
      const item = wanted.get(key)!;
      let point: [number, number] | null = null;
      try {
        point = await geocodeCity(item.city, item.state);
      } catch {
        point = null;
      }
      memoryCache.set(key, { point, at: Date.now() });
      if (admin) {
        try {
          await admin.from("geocode_cache").upsert({
            cache_key: key,
            city: item.city,
            state: item.state ?? null,
            latitude: point?.[0] ?? null,
            longitude: point?.[1] ?? null,
            status: point ? "ok" : "not_found",
            provider: "nominatim",
            updated_at: new Date().toISOString(),
          });
        } catch {
          // Cache persistente é otimização; sem ele o radar segue.
        }
      }
      if (point) {
        locations.push({ key, latitude: point[0], longitude: point[1], source: "city_fallback" });
      }
    }

    return { locations };
  });

const locationInputSchema = z.object({
  deviceId: z.string().uuid(),
  latitude: z.number().min(-90).max(90).nullable(),
  longitude: z.number().min(-180).max(180).nullable(),
  mapsUrl: z.string().trim().max(500).nullable(),
});

/** Ajuste manual de localização da RB (override opcional, só ADM). */
export const updateDeviceLocation = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data) => locationInputSchema.parse(data))
  .handler(async ({ context, data }): Promise<{ ok: boolean; erro?: string }> => {
    const { supabase, userId } = context;
    const { data: roleData } = await supabase
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .maybeSingle();
    if (!roleData || roleData.role !== "adm") {
      return { ok: false, erro: "Somente administradores podem ajustar a localização." };
    }
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await (supabaseAdmin as any)
      .from("hotspot_devices")
      .update({
        latitude: data.latitude,
        longitude: data.longitude,
        maps_url: data.mapsUrl || null,
      })
      .eq("id", data.deviceId);
    if (error) return { ok: false, erro: "Não foi possível salvar a localização." };
    return { ok: true };
  });
