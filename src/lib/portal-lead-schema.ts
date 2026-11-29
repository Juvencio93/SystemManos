/**
 * Schema do cadastro do visitante (LGPD + ECA Digital) — módulo puro,
 * sem import de servidor: o validador do portal UniFi usa este schema no
 * top-level do módulo de server functions, e o TanStack Start proíbe
 * import de `*.server.ts` no bundle do cliente fora dos handlers.
 * `portal.server.ts` reexporta daqui para compatibilidade.
 */
import { z } from "zod";

export const portalLeadBaseSchema = z.object({
  slug: z.string().trim().min(1).max(120),
  fullName: z.string().trim().min(3, "Informe seu nome completo").max(120),
  // E-mail removido do check-in (fricção sem uso no marketing, que é via
  // WhatsApp). Mantido opcional no schema para compatibilidade.
  email: z.string().trim().max(180).optional().default(""),
  countryCode: z
    .string()
    .trim()
    .regex(/^\+\d{1,4}$/, "Código do país inválido")
    .default("+55"),
  phone: z
    .string()
    .trim()
    .min(8, "Informe um WhatsApp válido")
    .max(20)
    .refine((val) => /^\d+$/.test(val), "Informe apenas números no WhatsApp")
    .refine((val) => !/^0+$/.test(val), "WhatsApp inválido"),
  // Cidade é obrigatória: dado útil pro lojista (de onde vem o movimento),
  // atrito baixo para o visitante.
  city: z.string().trim().min(2, "Informe sua cidade").max(120),
  consent: z.boolean().refine((val) => val === true, "E necessário aceitar a política LGPD"),
  marketingConsent: z.boolean().default(false),
  // Verificação de idade (ECA Digital, Lei 15.211/2025): o portal pergunta
  // se o visitante tem 18 anos ou mais. Menor de 18 anos só conecta com o
  // nome do responsável e o aceite dele — o responsável autoriza o
  // tratamento, não o menor.
  ageGroup: z.enum(["adult", "minor"]),
  guardianName: z.string().trim().max(120).optional().default(""),
  guardianConsent: z.boolean().default(false),
  deviceType: z.string().trim().max(40).optional(),
  userAgent: z.string().trim().max(400).optional(),
  mac: z.string().trim().max(100).optional(),
  ip: z.string().trim().max(100).optional(),
  apMac: z.string().trim().max(100).optional(),
  hotspotLogin: z.string().url().max(2000).optional(),
  hotspotLoginOnly: z.string().url().max(2000).optional(),
  hotspotOrig: z.string().url().max(2000).optional(),
  hotspotLinkOrig: z.string().url().max(2000).optional(),
  hotspotHandoff: z.string().uuid().optional(),
});

/**
 * Schema completo do cadastro (base + regra do menor). O `.omit()` do zod
 * não aceita schemas com refinements — por isso o UniFi deriva do base e
 * reaplica a regra do menor no schema dele.
 */
export const portalLeadSchema = portalLeadBaseSchema.superRefine((data, ctx) => {
  if (data.ageGroup !== "minor") return;
  if (data.guardianName.trim().length < 3) {
    ctx.addIssue({
      code: "custom",
      path: ["guardianName"],
      message: "Informe o nome do responsável",
    });
  }
  if (data.guardianConsent !== true) {
    ctx.addIssue({
      code: "custom",
      path: ["guardianConsent"],
      message: "O responsável precisa autorizar",
    });
  }
});
