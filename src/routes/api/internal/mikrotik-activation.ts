import { heartbeatScript } from "@/lib/rb-heartbeat-script.server";
import { buildActivationScript } from "@/lib/mikrotik-kit";
import { createHmac, timingSafeEqual } from "node:crypto";
import { createFileRoute } from "@tanstack/react-router";
import { hotspotRouterToken } from "@/lib/hotspot-router-auth";
import baseScript from "../../../../public/mikrotik/MANOS-HOTSPOT-BASE.rsc?raw";

const baseUrl = "https://manostech-system.com.br";

function authorizedDownload(identity: string, exp: string, kind: string, sig: string, secret: string, version: string | null) {
  if (!/^MT-[A-Z0-9-]{6,48}$/.test(identity) || !/^\d{13}$/.test(exp) || Number(exp) < Date.now() || !["setup", "activation", "heartbeat"].includes(kind)) return false;
  const expected = createHmac("sha256", secret).update(`${identity}.${exp}.${kind}${version === null ? "" : `.${version}`}`).digest("hex");
  return expected.length === sig.length && timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
}

export const Route = createFileRoute("/api/internal/mikrotik-activation")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const url = new URL(request.url);
        const identity = url.searchParams.get("router") ?? "";
        const exp = url.searchParams.get("exp") ?? "";
        const sig = url.searchParams.get("sig") ?? "";
        const kind = url.searchParams.get("kind") ?? "activation";
        const version = url.searchParams.get("assignmentVersion");
        const credentialSecret = process.env["HOTSPOT_CREDENTIAL_SECRET"]?.trim();
        if (!credentialSecret || !authorizedDownload(identity, exp, kind, sig, credentialSecret, version)) {
          return new Response("Unauthorized", { status: 401 });
        }

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { data: device, error } = await (supabaseAdmin as any).from("hotspot_devices").select("assignment_version,credential_version").eq("router_identity",identity).maybeSingle();
        if (error || !device || (version === null ? device.assignment_version !== 0 : String(device.assignment_version) !== version)) return new Response("Download expirado após transferência", { status:409 });
        let script: string;
        if (kind === "setup") {
          const radiusHost = process.env["MIKROTIK_RADIUS_HOST"]?.trim();
          const radiusSecret = process.env["MIKROTIK_RADIUS_SECRET"]?.trim();
          const token = hotspotRouterToken(identity, device.credential_version);
          if (!radiusHost || !/^[A-Za-z0-9.-]{1,253}$/.test(radiusHost) || !radiusSecret || !/^[A-Za-z0-9_-]{16,128}$/.test(radiusSecret) || !token) {
            return new Response("Initial kit unavailable", { status: 503 });
          }
          // The physical port layout is prepared only on first installation.
          // Later assignments arrive through the heartbeat and do not import this kit.
          script = `${baseScript}\n${buildActivationScript(identity, radiusHost, radiusSecret)}\n${heartbeatScript(identity, token)}`;
        } else if (kind === "heartbeat") {
          const token = hotspotRouterToken(identity, device.credential_version);
          if (!token) return new Response("Heartbeat unavailable", { status: 503 });
          script = heartbeatScript(identity, token);
        } else if (kind === "activation") {
          const radiusHost = process.env["MIKROTIK_RADIUS_HOST"]?.trim();
          const radiusSecret = process.env["MIKROTIK_RADIUS_SECRET"]?.trim();
          if (!radiusHost || !/^[A-Za-z0-9.-]{1,253}$/.test(radiusHost) || !radiusSecret || !/^[A-Za-z0-9_-]{16,128}$/.test(radiusSecret)) {
            return new Response("RADIUS activation unavailable", { status: 503 });
          }
          script = buildActivationScript(identity, radiusHost, radiusSecret);
        } else {
          return new Response("Unsupported file kind", { status: 400 });
        }

        return new Response(script, {
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store, no-cache, must-revalidate",
            "content-disposition": `attachment; filename="${identity}-${kind}.rsc"`,
          },
        });
      },
    },
  },
});
