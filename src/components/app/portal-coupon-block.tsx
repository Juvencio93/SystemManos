import { useEffect, useRef, useState } from "react";
import { Check, Copy, TicketPercent } from "lucide-react";

import type { PortalCoupon } from "@/lib/portal-coupon";

/**
 * Bloco opcional do cupom na tela de sucesso do portal. Só é renderizado
 * quando a campanha tem um código configurado — sem cupom, nada aparece.
 *
 * O cupom é SÓ a exibição do código: não gera desconto nem valida uso.
 * A cópia usa a Clipboard API e cai para seleção manual do código quando
 * ela não está disponível (navegador cativo / contexto sem HTTPS): o campo
 * fica selecionado para o visitante copiar com o toque longo.
 */
export function PortalCouponBlock({ coupon }: { coupon: PortalCoupon }) {
  const [copied, setCopied] = useState(false);
  const [manualCopy, setManualCopy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copyCode = async () => {
    setManualCopy(false);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard indisponível");
      await navigator.clipboard.writeText(coupon.code);
      setCopied(true);
      return;
    } catch {
      // Fallback: seleciona o código no campo e tenta a cópia legada.
      const input = inputRef.current;
      if (input) {
        input.focus();
        input.select();
        try {
          document.execCommand("copy");
          setCopied(true);
          return;
        } catch {
          // Segue para a seleção manual abaixo.
        }
      }
      setManualCopy(true);
    }
  };

  return (
    <div className="space-y-3 rounded-2xl border border-dashed border-[color:var(--portal-border)] bg-[color:var(--portal-surface-alt)] p-5">
      <p className="flex items-center justify-center gap-2 text-sm font-bold text-[color:var(--portal-text)]">
        <TicketPercent className="size-4 text-primary" />
        Você ganhou um cupom!
      </p>
      <p className="text-xs leading-relaxed text-[color:var(--portal-muted)]">
        Apresente este código no caixa na sua próxima visita.
      </p>
      <div className="flex flex-col gap-2.5">
        <input
          ref={inputRef}
          readOnly
          value={coupon.code}
          aria-label="Código do cupom"
          onFocus={(event) => event.target.select()}
          className="w-full rounded-xl border border-[color:var(--portal-border)] bg-[color:var(--portal-surface)] px-3 py-3.5 text-center text-2xl font-extrabold tracking-[0.2em] text-[color:var(--portal-text)] outline-none"
        />
        <button
          type="button"
          onClick={copyCode}
          className="flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-primary px-4 text-sm font-semibold text-primary-foreground transition hover:opacity-90"
        >
          {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
          {copied ? "Copiado!" : "Copiar código"}
        </button>
      </div>
      {manualCopy && (
        <p role="status" className="text-xs font-medium text-[color:var(--portal-muted)]">
          Não foi possível copiar automaticamente — o código está selecionado, toque e segure para copiar.
        </p>
      )}
      {coupon.terms && (
        <p className="text-xs leading-relaxed text-[color:var(--portal-muted)]">{coupon.terms}</p>
      )}
    </div>
  );
}
