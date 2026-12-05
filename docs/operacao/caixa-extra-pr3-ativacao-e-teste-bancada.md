# Caixa Extra v1 — PR 3: ativação e teste de bancada

> **Escopo:** PR 3 (RADIUS + portal pago) da Entrega 1 do Caixa Extra v1.
> Não inclui: relatório Caixa Extra, expurgo, kit `.rsc` (walled garden dos PSPs
> é PR 4) nem EFI. A migration da PR 3 (`20261205150000`) ainda **não foi
> aplicada em produção** — aplicar antes do teste ao vivo (ela só adiciona a
> coluna `hotspot_access_grants.grant_kind` e a tabela `wifi_pix_redeem_blocks`).

## 1. O que a PR 3 entrega (resumo)

- **RADIUS:** passe pago ativo → `Session-Timeout = min(tempo restante, 2 h)`
  (fatia de 2 h, renovação transparente) + banda do plano. Cortesia 256k/256k,
  5 min, `Idle-Timeout` 15 s. Lead grant em filial no modo pago é negado.
- **Portal pago:** só planos ativos → QR PIX + botão "Copiar código PIX" (a
  cortesia de 5 min ativa **só** no clique de copiar) + polling a cada 4 s +
  botão "Já paguei, verificar agora" + QR expira em 10 min.
- **Pós-pagamento:** logout → login local na RB (navegação para o gateway
  local, nunca fetch) para derrubar a sessão 256k e abrir a cheia. Sem CoA.
- **Resgate:** código de 8 caracteres Base32, busca sempre filtrada por
  `branch_id` + status `paid` + não expirado, rate-limit por filial
  (30 falhas/10 min → bloqueio de 15 min), revogação imediata do grant do MAC
  antigo.
- **Backoff da cortesia (trava 5):** acima de 5 cortesias não pagas/10 min na
  filial, a cortesia seguinte cai de 5 min para 2 min; teto por filial de
  25/hora (configurável em `grace_circuit_breaker_per_hour`).

## 2. Checklist de ativação por filial

Marcar cada item antes de testar. A filial só vende tempo quando **todos**
estiverem OK; se qualquer um falhar, o portal cai no gratuito (fail-open) e o
visitante não percebe nada.

| # | Item | Como conferir |
|---|------|---------------|
| 1 | PSP validado | Painel → Filial → Recebimento Pix: status **ativo** (Asaas ou Mercado Pago). Ao salvar, o backend valida o token de verdade no PSP. Sem PSP validado, não há portal pago. |
| 2 | Pelo menos 1 plano ativo | Painel → Filial → Planos de Wi-Fi pago: plano com tempo, preço, download e upload preenchidos e `is_active = true`. Sem plano ativo, o portal mostra "vendas pausadas". |
| 3 | Client Isolation na RB/AP | **Obrigatório (trava 5).** Na interface wireless do cliente (WinBox → Wireless → Interfaces → a interface do Wi-Fi → aba Wireless): `Default Forward` **desmarcado (Off)**. Sem isso, qualquer aparelho na rede aberta descobre o MAC de quem pagou e o clona. |
| 4 | RB com o kit atual | O kit do hotspot precisa estar na versão que usa o `login.html` com handoff (`/api/public/hotspot-entry`). Gateway local do kit atual: `192.168.88.1`. |
| 5 | Relógio da RB certo | NTP ativo. O fatiamento de 2 h e a expiração do QR dependem do relógio da RB e do servidor estarem certos. |
| 6 | Chaves de teste | **Asaas sandbox** ou **Mercado Pago de teste**: conta de teste do PSP com chave PIX de teste (o QR gerado só é pagável pela conta de teste correspondente). Anotar qual PSP está em uso na filial de teste. |

> **Rollback imediato:** no painel, em Recebimento Pix, mude o modo para
> `off` (ou desative o PSP). A filial volta ao portal gratuito na hora; os
> passes já pagos continuam válidos até expirar.

## 3. Material do teste

- RB de bancada com o kit atual, Wi-Fi aberto, ao alcance de um celular.
- 2 aparelhos: **iPhone** e **Android** (o iPhone usa MAC aleatório por rede;
  o Android também pode — desligar o MAC aleatório **não** é necessário, o
  resgate existe justamente para isso).
- Conta de teste do PSP (Asaas sandbox ou MP) com saldo para pagar os planos.
- Cronômetro e um medidor de velocidade (ex.: fast.com).

## 4. Passo a passo do teste ao vivo

### Cenário A — fluxo completo (o principal)

1. Conecte o iPhone no Wi-Fi da RB. O portal cativo abre o **portal pago**
   (planos com preço e tempo). Se abrir o portal gratuito, volte ao
   checklist (item 1 ou 2).
2. Escolha um plano (ex.: 1 hora). O aviso LGPD aparece antes do PIX.
3. Toque em **"Gerar código PIX"**. O QR aparece com o tempo de expiração
   (10 min).
4. **Antes de pagar**, toque em **"Copiar código PIX"**.
   - **Esperado:** a internet abre na hora, mas lenta (cortesia 256k).
     Confirme: abra o fast.com — a velocidade deve ficar perto de
     0,25 Mbps. A tela mostra "Internet liberada por 5 minutos".
   - **Não pague ainda:** deixe a cortesia rodando e confirme que o QR
     continua na tela (o código já está na área de transferência).
5. Pague o PIX no app do banco (conta de teste do PSP).
6. **Esperado:** em até ~4 s a tela vira **"Pagamento confirmado!"** com o
   tempo comprado e o **código de resgate** (ex.: `K7M9-P2X4`). Anote o
   código.
7. Toque em **"Conectar com velocidade cheia"** (ou aguarde a contagem de
   8 s).
   - **Esperado:** a sessão 256k cai e a sessão cheia abre sozinha (logout
     → login local na RB). O fast.com agora mostra a velocidade do plano.
8. Navegue um pouco e confirme que a internet continua cheia.

### Cenário B — resgate com troca de aparelho (código de 8 caracteres)

1. Com o passe do cenário A ativo no iPhone, **esqueça a rede** no iPhone
   (ou use o Android) e reconecte — o aparelho agora tem outro MAC.
2. No portal pago, toque em **"Já paguei e mudei de aparelho? Recuperar
   acesso"**.
3. Digite o código anotado no cenário A (aceita com ou sem traço, maiúscula
   ou minúscula).
4. **Esperado:** "Acesso recuperado" + o botão de conectar. O grant do MAC
   antigo é revogado na hora (o iPhone, se voltar, precisa resgatar de
   novo).
5. **Negativo:** digite um código errado 3 vezes — a mensagem é leiga
   ("Código não encontrado...") e **não** revela se o código existe.

### Cenário C — expiração da fatia de 2 h (renovação transparente)

1. Compre um plano longo (ex.: 8 h) ou aguarde a fatia de 2 h acabar.
2. **Esperado:** a sessão cai sozinha ao fim da fatia e o aparelho
   reconecta sozinho com velocidade cheia (o portal cativo redireciona e o
   passe ainda está ativo). O visitante não precisa pagar de novo nem
   digitar nada.
3. **Estorno:** se o pagamento for estornado, a renovação é negada e o
   acesso cai em no máximo 2 h (fim da fatia), sem precisar de CoA.

### Cenário D — QR expira em 10 min

1. Gere um QR e **não** pague nem copie.
2. Aguarde 10 min.
3. **Esperado:** a tela volta aos planos com "Este código expirou — gere um
   novo." Pagar depois disso não libera (o dinheiro fica com o PSP;
   estorno é com o estabelecimento).

### Cenário E — cortesia só no clique de copiar (anti-abuso)

1. Gere um QR e **não** toque em copiar.
2. **Esperado:** sem internet até copiar ou pagar. A cortesia não ativa
   sozinha ao gerar o QR.
3. Copie 2 vezes seguidas com o mesmo QR: a segunda cópia **não** renova a
   cortesia (replay idempotente — os 5 min contam da primeira cópia).
4. Gere um 2º QR com o mesmo MAC sem pagar o 1º: a cortesia do 2º QR também
   vale (limite: 2 cortesias não pagas/24 h por MAC). No 3º QR sem pagar,
   a cortesia é negada ("Você já usou a internet grátis...").

### Cenário F — backoff da cortesia (trava 5)

1. Com 3 aparelhos (ou MACs rotacionados), gere QR e copie em sequência
   rápida (6 cortesias não pagas em 10 min na filial).
2. **Esperado:** a 6ª cortesia dura **2 min** em vez de 5 (a tela mostra o
   tempo menor). O QR continua gerando normalmente.

### Cenário G — filial sem PSP cai no gratuito (fail-open)

1. Numa filial sem PSP validado (ou com o modo em `off`), conecte no Wi-Fi.
2. **Esperado:** abre o portal **gratuito** normal (formulário de lead),
   sem nenhum erro e sem menção a pagamento.

## 5. O que anotar e reportar

Para cada cenário: **passou / falhou**, o que apareceu na tela (print ajuda),
e, se falhou, em qual passo parou. Anotar também:

- PSP usado (Asaas sandbox ou Mercado Pago) e o plano comprado;
- velocidade medida na cortesia (fast.com) e na sessão cheia;
- se o logout → login do passo A7 aconteceu sozinho ou precisou tocar no
  botão;
- se o iPhone e o Android se comportaram igual (o CNA do iOS fecha sozinho
  com mais frequência — nesse caso, o retorno cativo cai na tela "Você já
  tem Wi-Fi pago", com o código de resgate).

## 6. Falhas conhecidas / limites desta PR

- A renovação da fatia de 2 h depende do retorno cativo: se o CNA fechar e
  o aparelho não for redirecionado, o visitante volta ao portal e vê a tela
  "Você já tem Wi-Fi pago" (com o código de resgate) — é o comportamento
  esperado, não um bug.
- O walled garden dos PSPs (para o app do banco abrir sem pagar antes) é
  PR 4: nesta PR, o visitante precisa de dados móveis (ou da cortesia) para
  abrir o app do banco e pagar.
- Sem RB de bancada, os fluxos acima foram validados por testes
  automatizados (vitest) e typecheck/build — o teste ao vivo na RB é o
  aceite final.
