import { describe, expect, it } from "vitest";

import {
  UNIFI_PORTAL_BASE_URL,
  UNIFI_WALLED_GARDEN_DOMAINS,
  buildUnifiGuide,
  buildUnifiSiteName,
  unifiInformUrl,
} from "./unifi-guide";

describe("UNIFI_WALLED_GARDEN_DOMAINS", () => {
  it("é a lista REAL do kit MikroTik v4 — nada inventado", () => {
    // A mesma lista do gerador MikroTik (login.html v4 / MANOS-HOTSPOT-BASE.rsc).
    // Turnstile NÃO entra: o portal do visitante não usa Turnstile.
    expect(UNIFI_WALLED_GARDEN_DOMAINS).toEqual([
      "manostech-system.com.br",
      "*.manostech-system.com.br",
      "idzvginmbesnkcaapehh.supabase.co",
    ]);
  });
});

describe("buildUnifiSiteName", () => {
  it("normaliza o slug da empresa como nome do site", () => {
    expect(buildUnifiSiteName("bar-do-ze")).toBe("bar-do-ze");
    expect(buildUnifiSiteName("Bar_Do_Zé!")).toBe("bar-do-z");
    expect(buildUnifiSiteName("")).toBe("loja");
  });
});

describe("unifiInformUrl", () => {
  it("aponta o AP para http://host:8080/inform", () => {
    expect(unifiInformUrl("https://unifi.provedor.com.br:8443")).toBe(
      "http://unifi.provedor.com.br:8080/inform",
    );
    expect(unifiInformUrl("https://10.0.0.5:8443/")).toBe("http://10.0.0.5:8080/inform");
  });
});

describe("buildUnifiGuide", () => {
  const base = {
    companyName: "Bar do Zé",
    siteName: "manostech-bar-do-ze",
    portalUrl: `${UNIFI_PORTAL_BASE_URL}/guest/s/manostech-bar-do-ze`,
    controllerBaseUrl: "https://unifi.provedor.com.br:8443",
    apMac: "AA:BB:CC:11:22:33",
    provisioningStatus: "provisioned" as const,
  };

  it("traz as 4 pré-condições e o set-inform 2x", () => {
    const guide = buildUnifiGuide(base);
    expect(guide).toContain("padrão de fábrica");
    expect(guide).toContain("TCP 8080");
    expect(guide).toContain("UDP 3478");
    expect(guide).toContain("Pending Adoption");
    expect(guide).toContain("set-inform http://unifi.provedor.com.br:8080/inform");
    // O firmware exige o comando 2 vezes.
    expect(guide.match(/set-inform http:\/\/unifi\.provedor\.com\.br:8080\/inform/g)).toHaveLength(2);
    expect(guide).toContain(base.portalUrl);
    expect(guide).toContain("AA:BB:CC:11:22:33");
  });

  it("com provisionamento feito, não inclui os passos manuais", () => {
    const guide = buildUnifiGuide(base);
    expect(guide).not.toContain("PASSOS MANUAIS NO CONTROLLER");
  });

  it("sem provisionamento, inclui os 3 passos manuais com o walled garden real", () => {
    const guide = buildUnifiGuide({ ...base, provisioningStatus: "manual_pending" });
    expect(guide).toContain("PASSOS MANUAIS NO CONTROLLER");
    expect(guide).toContain("Criar o site");
    expect(guide).toContain("Apontar o portal externo");
    expect(guide).toContain(base.portalUrl);
    for (const domain of UNIFI_WALLED_GARDEN_DOMAINS) {
      expect(guide).toContain(domain);
    }
  });

  it("com falha, mostra o erro e os passos manuais", () => {
    const guide = buildUnifiGuide({
      ...base,
      provisioningStatus: "failed",
      provisioningError: "O controller recusou o login (HTTP 401).",
    });
    expect(guide).toContain("FALHOU");
    expect(guide).toContain("O controller recusou o login (HTTP 401).");
    expect(guide).toContain("PASSOS MANUAIS NO CONTROLLER");
  });

  it("avisa quando o AP já está adotado em outro lugar", () => {
    const guide = buildUnifiGuide({ ...base, apAlreadyAdopted: true });
    expect(guide).toContain("AP JÁ ADOTADO EM OUTRO LUGAR");
    expect(guide).toContain("Forget");
  });
});
