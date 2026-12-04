export const OPEN_PRE_SALE_EVENT = "manostech:open-pre-sale";

export interface PreSaleChatContext {
  summary?: string | undefined;
}

export function openPreSaleChat(context?: PreSaleChatContext | unknown) {
  if (typeof window === "undefined") return;
  const summary =
    context && typeof context === "object" && "summary" in context
      ? (context as PreSaleChatContext).summary
      : undefined;
  window.dispatchEvent(
    new CustomEvent<PreSaleChatContext>(OPEN_PRE_SALE_EVENT, { detail: { summary } }),
  );
}
