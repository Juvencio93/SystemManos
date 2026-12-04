import { describe, expect, it } from "vitest";

import { nearestScrollTarget } from "./scroll-into-view";

// O botão Conectar é o último elemento do formulário: centralizá-lo rolava
// o documento até o fim e o botão parava no meio da tela, com um vão preto
// embaixo. "Nearest" rola só o necessário — descendo, a base do elemento
// para 16px acima da base da tela; se já estiver visível, não rola nada.
describe("nearestScrollTarget", () => {
  it("elemento abaixo da tela: rola o mínimo para a base ficar 16px acima da base da tela", () => {
    // Caso real da demo no celular (390×844): botão em 894–950 com scrollY 488.
    // Centralizar pedia 988 (travado na rolagem máxima, 763) e o botão parava
    // em 619px; "nearest" pede 610 e o botão para em 772–828, na posição padrão.
    expect(
      nearestScrollTarget({
        elementTop: 894,
        elementBottom: 950,
        scrollY: 488,
        viewportHeight: 844,
      }),
    ).toBe(610);
  });

  it("elemento totalmente visível: não rola", () => {
    expect(
      nearestScrollTarget({
        elementTop: 200,
        elementBottom: 256,
        scrollY: 488,
        viewportHeight: 844,
      }),
    ).toBeNull();
  });

  it("elemento acima da tela: rola o mínimo para o topo ficar 16px abaixo do topo", () => {
    expect(
      nearestScrollTarget({
        elementTop: -50,
        elementBottom: 10,
        scrollY: 500,
        viewportHeight: 844,
      }),
    ).toBe(434);
  });

  it("elemento 1px além da base: rola só 1px", () => {
    expect(
      nearestScrollTarget({
        elementTop: 773,
        elementBottom: 829,
        scrollY: 500,
        viewportHeight: 844,
      }),
    ).toBe(501);
  });

  it("elemento exatamente na folga: não rola", () => {
    expect(
      nearestScrollTarget({
        elementTop: 772,
        elementBottom: 828,
        scrollY: 610,
        viewportHeight: 844,
      }),
    ).toBeNull();
  });

  it("com reserva da barra fixa: campo para acima do botão fixo, nunca atrás dele", () => {
    // Checkbox "Opcional" no celular: com o botão Conectar fixo em 780–836,
    // a base visível termina em 756 (844 − 16 − 72). O checkbox em 808–824
    // rola até 740–756 — totalmente visível acima do botão.
    expect(
      nearestScrollTarget({
        elementTop: 808,
        elementBottom: 824,
        scrollY: 471,
        viewportHeight: 844,
        bottomReserve: 72,
      }),
    ).toBe(539);
  });

  it("com reserva, campo já acima da barra: não rola", () => {
    expect(
      nearestScrollTarget({
        elementTop: 740,
        elementBottom: 756,
        scrollY: 539,
        viewportHeight: 844,
        bottomReserve: 72,
      }),
    ).toBeNull();
  });
});
