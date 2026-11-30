import type { ReactNode } from "react";
import { CheckCircle2, MessageCircle, Play, Tag, Wifi } from "lucide-react";
import logo from "@/assets/manos-tech-logo-institutional.png";

/**
 * Mockup ESTÁTICO do portal cativo, em JSX puro — sem iframe, sem vídeo,
 * sem animação em loop. Reproduz a estrutura visual real do portal
 * (identidade + banner + formulário + botão "Conectar ao Wi-Fi", e o estado
 * de sucesso com liberação + cupom), com a marca do negócio de demonstração
 * que a landing já usa (Boteco do Barão). Não é imagem: é código, então
 * carrega instantâneo e não pesa no celular. Todo o conteúdo é decorativo
 * (aria-hidden): o formulário é só visual, nenhum controle responde.
 */

function PhoneFrame({ children, label }: { children: ReactNode; label: string }) {
  return (
    <div className="mx-auto w-full max-w-[320px] px-2">
      <div className="relative rounded-[2.9rem] border border-[#3a3d42] bg-[#17181a] p-[3px] shadow-[0_20px_50px_rgba(0,0,0,.5)] ring-1 ring-white/[0.06]">
        <span
          className="absolute -left-[2px] top-28 h-14 w-[3px] rounded-l bg-[#2a2d31]"
          aria-hidden="true"
        />
        <span
          className="absolute -right-[2px] top-36 h-20 w-[3px] rounded-r bg-[#2a2d31]"
          aria-hidden="true"
        />
        <div
          className="pointer-events-none absolute left-1/2 top-2.5 z-20 flex h-[16px] w-[68px] -translate-x-1/2 items-center justify-end rounded-full bg-black pr-2"
          aria-hidden="true"
        >
          <span
            className="size-[6px] rounded-full bg-[#16202b] ring-1 ring-white/10"
            aria-hidden="true"
          />
        </div>
        <div
          className="overflow-hidden rounded-[2.6rem] bg-white text-slate-900"
          aria-hidden="true"
          aria-label={label}
        >
          {children}
        </div>
        <div
          className="pointer-events-none absolute bottom-2.5 left-1/2 z-20 h-1 w-[80px] -translate-x-1/2 rounded-full bg-white/60"
          aria-hidden="true"
        />
      </div>
    </div>
  );
}

function PortalConnectScreen() {
  return (
    <div className="flex min-h-[600px] flex-col px-5 pb-6 pt-9 text-center">
      <img src={logo} alt="" className="mx-auto size-16 rounded-full object-contain" />
      <p className="mt-3 text-xl font-bold tracking-tight text-slate-900">Boteco do Barão</p>
      <p className="mt-1 text-xs text-slate-500">Unidade Manos Tech</p>

      <div className="relative mt-5 flex min-h-[118px] flex-col items-center justify-center gap-2 overflow-hidden rounded-2xl bg-gradient-to-br from-cyan-500 via-sky-600 to-emerald-500 px-4 py-5">
        <span className="flex size-10 items-center justify-center rounded-full bg-white/20 ring-1 ring-white/40">
          <Play className="size-5 fill-white text-white" aria-hidden="true" />
        </span>
        <span className="rounded-full bg-black/25 px-2.5 py-1 text-[11px] font-semibold text-white">
          Vídeo · até 10s
        </span>
      </div>

      <div className="mt-5 space-y-3 text-left">
        <div>
          <p className="text-xs font-semibold text-slate-700">Nome completo</p>
          <div className="mt-1.5 h-11 rounded-xl border border-slate-200 bg-slate-50" />
        </div>
        <div>
          <p className="text-xs font-semibold text-slate-700">WhatsApp</p>
          <div className="mt-1.5 h-11 rounded-xl border border-slate-200 bg-slate-50" />
        </div>
        <p className="flex items-start gap-2 text-[11px] leading-4 text-slate-500">
          <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border border-cyan-600 bg-cyan-600 text-white">
            <CheckCircle2 className="size-3" aria-hidden="true" />
          </span>
          Autorizo o contato pelo WhatsApp
        </p>
      </div>

      <div className="mt-auto pt-6">
        <span className="flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-cyan-500 text-sm font-bold text-white">
          <Wifi className="size-5" aria-hidden="true" />
          Conectar ao Wi-Fi
        </span>
        <p className="mt-4 text-[10px] leading-4 text-slate-400">
          Navegação segura e criptografada
          <br />
          Tecnologia Manos Tech
        </p>
      </div>
    </div>
  );
}

function PortalSuccessScreen() {
  return (
    <div className="flex min-h-[600px] flex-col px-5 pb-6 pt-9 text-center">
      <span className="mx-auto flex size-16 items-center justify-center rounded-full bg-emerald-100 ring-1 ring-emerald-200">
        <CheckCircle2 className="size-9 text-emerald-600" aria-hidden="true" />
      </span>
      <p className="mt-4 text-xl font-bold tracking-tight text-slate-900">Check-in concluído!</p>
      <p className="mt-1 text-sm text-slate-500">Sua internet foi liberada.</p>

      <div className="mt-5 rounded-2xl border border-slate-200 bg-slate-50 p-4">
        <p className="text-base font-bold text-slate-900">Boteco do Barão</p>
      </div>

      <div className="mt-4 rounded-2xl border-2 border-dashed border-cyan-300 bg-cyan-50 p-4 text-left">
        <p className="flex items-center gap-2 text-sm font-bold text-cyan-800">
          <Tag className="size-4" aria-hidden="true" />
          Cupom de boas-vindas
        </p>
        <p className="mt-1 text-xs leading-5 text-cyan-900/70">Aproveite a oferta.</p>
        <span className="mt-3 flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-[#25d366] text-sm font-bold text-white">
          <MessageCircle className="size-4" aria-hidden="true" />
          Receber no WhatsApp
        </span>
      </div>

      <p className="mt-auto pt-6 text-[10px] leading-4 text-slate-400">
        Navegação segura e criptografada
        <br />
        Tecnologia Manos Tech
      </p>
    </div>
  );
}

export function StaticPortalPhone({ variant }: { variant: "connect" | "success" }) {
  return (
    <PhoneFrame
      label={
        variant === "connect" ? "Portal cativo do Boteco do Barão" : "Check-in concluído no portal"
      }
    >
      {variant === "connect" ? <PortalConnectScreen /> : <PortalSuccessScreen />}
    </PhoneFrame>
  );
}
