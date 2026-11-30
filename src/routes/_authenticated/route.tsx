import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";

import { AppShell } from "@/components/app/app-shell";
import { GlobalChatWidget } from "@/components/app/chat/GlobalChatWidget";
import { ChatPresenceProvider } from "@/components/app/chat/ChatPresenceProvider";
import { supabase, ensureClientSession } from "@/integrations/supabase/client";
import { AppErrorBoundary } from "@/components/app/AppErrorBoundary";

export const Route = createFileRoute("/_authenticated")({
  ssr: false,
  beforeLoad: async () => {
    // CAUSA DA QUEDA DE SESSÃO NO RELOAD DIRETO (observada ao vivo como ADM
    // e como revendedor): a sessão do navegador vive só em memória e nasce
    // vazia a cada reload — a hidratação a partir do cookie httpOnly é
    // assíncrona (fetchSessionFn). O guard chamava getUser() direto, e sem
    // sessão em memória o supabase-js devolve erro na hora, antes da
    // hidratação terminar — o usuário era mandado ao /auth com cookie
    // válido. Na navegação pelo menu a sessão já estava em memória e
    // passava. Esperar a hidratação aqui resolve o reload em qualquer
    // rota protegida (é idempotente e vira no-op nos cliques do menu).
    await ensureClientSession();
    const { data, error } = await supabase.auth.getUser();
    if (error || !data.user) throw redirect({ to: "/auth" });
    return {
      user: data.user,
      supabase, // Injecting supabase client into route context
    };
  },
  component: () => (
    <AppErrorBoundary>
      <ChatPresenceProvider>
        <AppShell>
          <Outlet />
          <GlobalChatWidget />
        </AppShell>
      </ChatPresenceProvider>
    </AppErrorBoundary>
  ),
});

