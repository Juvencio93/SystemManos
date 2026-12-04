import { describe, expect, it } from "vitest";

import { isFrameDocumentReady, shouldResetFrameLoaded } from "./iframe-ready";

// O overlay "Carregando portal…" tem que sumir quando o documento do iframe
// estiver pronto (interactive = HTML lido, formulário visível) — NÃO esperar
// o onLoad, que só dispara quando TODOS os recursos terminam.
describe("isFrameDocumentReady", () => {
  it("interactive = pronto (formulário visível, sem esperar o onLoad)", () => {
    expect(
      isFrameDocumentReady({ contentDocument: { readyState: "interactive" } }),
    ).toBe(true);
  });

  it("complete = pronto", () => {
    expect(
      isFrameDocumentReady({ contentDocument: { readyState: "complete" } }),
    ).toBe(true);
  });

  it("loading = não pronto", () => {
    expect(
      isFrameDocumentReady({ contentDocument: { readyState: "loading" } }),
    ).toBe(false);
  });

  it("sem documento = não pronto", () => {
    expect(isFrameDocumentReady({ contentDocument: null })).toBe(false);
    expect(isFrameDocumentReady(null)).toBe(false);
    expect(isFrameDocumentReady(undefined)).toBe(false);
  });
});

// O overlay "Carregando portal…" tem que VOLTAR a cada reinício do loop
// (troca de `src`): sem o reset, o mockup fica preto até o novo documento
// pintar. Na primeira montagem não há `src` anterior — não reseta.
describe("shouldResetFrameLoaded", () => {
  it("primeira montagem (sem src anterior) = não reseta", () => {
    expect(shouldResetFrameLoaded(null, "/portal/demo-barao?autoplay=1")).toBe(false);
  });

  it("mesmo src = não reseta", () => {
    expect(
      shouldResetFrameLoaded(
        "/portal/demo-barao?autoplay=1&replay=1",
        "/portal/demo-barao?autoplay=1&replay=1",
      ),
    ).toBe(false);
  });

  it("src mudou (loop reiniciou) = reseta e mostra o carregando de novo", () => {
    expect(
      shouldResetFrameLoaded(
        "/portal/demo-barao?autoplay=1&replay=1",
        "/portal/demo-barao?autoplay=1&replay=2",
      ),
    ).toBe(true);
  });
});
