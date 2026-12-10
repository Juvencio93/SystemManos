/**
 * Caixa Extra v1 — testes do kit MikroTik da PR 1 (liberação silenciosa).
 *
 * O texto do kit é contrato com a RB de bancada: cada item do escopo da
 * PR 1 tem um assert aqui e no arquivo `.rsc` de atualização — se um dos
 * dois derivar, o teste quebra antes do preview.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  buildActivationScript,
  MIKROTIK_KIT_VERSION,
  PR1_DM_FIREWALL_COMMENT,
  PR1_LOGIN_BY,
  PR1_MAC_AUTH_MODE,
  PR1_PRIVATE_RELAY_HOSTS,
  PR1_TUNNEL_RADIUS_ADDRESS,
  PR1_TUNNEL_RADIUS_COMMENT,
  radiusMarker,
} from "./mikrotik-kit";

const PR1_UPDATE_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "public",
  "mikrotik",
  "MANOS-CAIXA-EXTRA-PR1-UPDATE.rsc",
);

describe("buildActivationScript (PR 1)", () => {
  const script = buildActivationScript("MT-BOTECOBARAO", "186.202.57.104", "segredo-de-teste-com-16-chars");

  it("liga login por MAC + mac-auth-mode no hsprof1 (rede de segurança)", () => {
    expect(script).toContain(`login-by=${PR1_LOGIN_BY}`);
    expect(script).toContain(`mac-auth-mode=${PR1_MAC_AUTH_MODE}`);
    expect(PR1_LOGIN_BY).toBe("mac,http-chap,http-pap");
    expect(PR1_MAC_AUTH_MODE).toBe("mac-as-username-and-password");
  });

  it("nunca emite radius-mac-authentication (não existe no RouterOS 7.23.1)", () => {
    expect(script).not.toContain("radius-mac-authentication");
  });

  it("bloqueia o Private Relay com NXDOMAIN nos dois domínios (T7)", () => {
    for (const host of PR1_PRIVATE_RELAY_HOSTS) {
      expect(script).toContain(`"${host}"`);
    }
    expect(script).toContain("type=NXDOMAIN");
  });

  it("liga o /radius incoming para receber o DM (UDP 3799)", () => {
    expect(script).toContain("/radius incoming set accept=yes port=3799");
  });

  it("cria a entrada /radius do túnel com o mesmo segredo da principal", () => {
    expect(PR1_TUNNEL_RADIUS_ADDRESS).toBe("10.77.0.1");
    expect(script).toContain(`address=${PR1_TUNNEL_RADIUS_ADDRESS}`);
    expect(script).toContain(`comment="${PR1_TUNNEL_RADIUS_COMMENT}"`);
    // O download é personalizado e assinado (URL com expiração de 10 min):
    // o segredo vai UMA vez, na variavel local — todo o resto do script
    // usa $radiusSecret. Arquivo estatico nunca pode conter segredo.
    expect(script).toContain("secret=$radiusSecret");
    expect(script.split("segredo-de-teste-com-16-chars").length - 1).toBe(1);
  });

  it("busca a entrada principal por service + address (não cloba a do túnel)", () => {
    expect(script).toContain("[/radius find where service=hotspot address=$radiusHost]");
    expect(script).not.toContain("[/radius find where service=hotspot]");
    expect(script).not.toContain("/radius set [find where service=hotspot]");
  });

  it("aceita o DM da VPS no topo da chain input (regra estreita)", () => {
    expect(script).toContain(`comment="${PR1_DM_FIREWALL_COMMENT}"`);
    expect(script).toContain("protocol=udp");
    expect(script).toContain(`src-address=${PR1_TUNNEL_RADIUS_ADDRESS}`);
    expect(script).toContain("dst-port=3799");
    expect(script).toContain("place-before=0");
  });

  it("não encurta o login-timeout (fora da v1) e não reescreve taxa por CoA", () => {
    expect(script).toContain("login-timeout=none");
    expect(script).not.toMatch(/login-timeout=(?!none)/);
    expect(script).not.toContain("Mikrotik-Rate-Limit");
  });

  it("marca o kit novo e o segredo só como hash no comentário", () => {
    expect(MIKROTIK_KIT_VERSION).toBe("2026.12.10.1");
    expect(radiusMarker("segredo-de-teste-com-16-chars")).toMatch(/^MANOS-RADIUS-[0-9a-f]{16}-V5$/);
    expect(script).toContain("MANOS-RADIUS-");
    expect(script).toContain("-V5");
  });
});

describe("MANOS-CAIXA-EXTRA-PR1-UPDATE.rsc (RBs já instaladas)", () => {
  const update = readFileSync(PR1_UPDATE_PATH, "utf8");

  it("aplica os mesmos itens do gerador (menos a entrada do túnel)", () => {
    expect(update).toContain("login-by=mac,http-chap,http-pap");
    expect(update).toContain("mac-auth-mode=mac-as-username-and-password");
    expect(update).toContain("mask.icloud.com");
    expect(update).toContain("mask-h2.icloud.com");
    expect(update).toContain("type=NXDOMAIN");
    expect(update).toContain("/radius incoming set accept=yes port=3799");
    expect(update).toContain('comment="MANOS-DM-ALLOW"');
    expect(update).toContain("dst-port=3799");
    expect(update).toContain("place-before=0");
  });

  it("nunca emite radius-mac-authentication nem login-timeout curto", () => {
    // O parâmetro é citado no cabeçalho como exclusão documentada — o que
    // não pode existir é o parâmetro sendo ATRIBUÍDO num comando.
    expect(update).not.toContain("radius-mac-authentication=");
    expect(update).not.toMatch(/login-timeout=\d/);
  });

  it("não cria entrada /radius (precisa do segredo — passo manual documentado)", () => {
    expect(update).not.toContain("/radius add");
    expect(update).not.toContain("secret=$");
    expect(update).toContain("10.77.0.1");
    expect(update).toContain("MANOS-RADIUS-TUNEL");
  });

  it("é idempotente: verifica antes de adicionar (nada duplica em 2ª importação)", () => {
    expect(update).toContain('[:len [/ip dns static find where name=$relayHost]] = 0');
    expect(update).toContain('[:len [/ip firewall filter find where comment="MANOS-DM-ALLOW"]] = 0');
    expect(update).toContain("MANOS-CAIXA-EXTRA-PR1|BEGIN|1");
    expect(update).toContain("MANOS-CAIXA-EXTRA-PR1|END|1");
  });
});
