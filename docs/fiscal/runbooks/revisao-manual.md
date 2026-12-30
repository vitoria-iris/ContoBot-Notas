# Runbook: nota em revisão manual (`manual_review`)

**Como chega aqui.** A emissão ou a reconciliação não teve resposta conclusiva do portal (timeout, erro de rede, fora do ar) por mais de `NFSE_UNCERTAIN_MAX_HOURS` (padrão 6 h) ou esgotou as 5 tentativas. A nota guarda o mesmo DPS (numeração nunca muda) e a reserva de crédito.

**Consulta automática (varredura).** A cada 30 minutos o worker pergunta à autoridade sobre as notas em `manual_review`, nos dois ambientes e em todos os workspaces:
- NFS-e (`ManualReviewSweepScheduler`): por DPS (`GET /dps/{idDps}` na ADN).
- NF-e e NFC-e (`NfeManualReviewSweepScheduler`, mensagem `nfe.manual_review_sweep`): por chave de acesso (consulta protocolo da SEFAZ), respeitando o disjuntor por UF. Nunca reenvia o XML.
- A autoridade diz que a nota existe (NFS-e autorizada; NF-e/NFC-e autorizada, denegada ou cancelada): a nota segue esse estado, como em qualquer reconciliação.
- Erro, timeout, serviço pausado pelo disjuntor ou resposta que não prova nada: **nada muda**.
- Limites: lote por rodada `MANUAL_REVIEW_SWEEP_BATCH` (50), no máximo `MANUAL_REVIEW_SWEEP_PER_TENANT` (10) por workspace por rodada, desligável com `MANUAL_REVIEW_SWEEP_ENABLED=false`. Notas com mais de `MANUAL_REVIEW_SWEEP_MAX_AGE_DAYS` (30) dias não são mais consultadas a cada 30 minutos, mas continuam sendo consultadas uma vez por dia (06:20 para NFS-e, 06:40 para NF-e/NFC-e), para ainda poderem terminar.

**Fim automático quando o governo confirma que a nota não existe.** Depois de `MANUAL_REVIEW_AUTO_DISCARD_AFTER_HOURS` (24, 0 desliga) horas em revisão, a mesma consulta encerra a nota se a resposta for decisiva:
- NFS-e: o portal confirma que o DPS nunca foi registrado, pelo menos 1 hora depois do último envio (mesma regra do "Descartar"). A nota vira `rejected` com `DISCARDED_AFTER_REVIEW`, crédito devolvido e webhook `nfse.invoice.rejected`.
- NF-e/NFC-e: a SEFAZ responde cStat 217 ("NF-e não consta na base de dados da SEFAZ") para a chave. A nota vira `rejected` (webhook `document.rejected`, crédito devolvido) e em seguida `discarded` com o código `SEFAZ_KEY_NOT_FOUND`. O número não é inutilizado sozinho: aparece em `nfe_number_gaps`, como acontece com qualquer nota descartada. NFC-e emitida off-line (`tpEmis` 9) nunca é encerrada assim.
- A mensagem da nota é "O governo confirmou que a nota não existe; crédito devolvido". Rodar de novo não devolve crédito nem dispara webhook de novo.
- Qualquer resposta que não seja decisiva (timeout, erro, disjuntor aberto, outro cStat) não muda nada.

**Aviso para pessoas.** Uma vez por dia (10:00, Brasília) o worker avisa sobre notas do ambiente real que continuam em revisão: um aviso depois de `MANUAL_REVIEW_WARN_FIRST_DAYS` (3) dias e outro `MANUAL_REVIEW_WARN_LAST_BEFORE_MAX_DAYS` (5) dias antes do limite de consulta (dia 25). Cada aviso é um e-mail aos administradores do workspace (o que aconteceu, "Tentar de novo" ou "Descartar", link da nota) e um e-mail aos endereços de `OPS_ALERT_EMAILS`. O que já foi avisado fica em `manual_review_warnings` (uma linha por nota, etapa e entrada em revisão), então não repete. Notas de teste não geram aviso. Desliga com `MANUAL_REVIEW_WARN_ENABLED=false`.

**Conferência da nota do portal.** O portal responde pelo id do DPS (CNPJ + série + número). Se esse número já foi usado por outra emissão (outro sistema, o Emissor Nacional, outra instalação do Corvo, a empresa cadastrada de novo), o portal devolve a OUTRA nota. Por isso, antes de aceitar qualquer nota do portal (resposta da emissão, reconciliação, varredura, descarte), o Corvo confere CNPJ do prestador, documento do tomador, valor do serviço (`vServ`), competência (`dCompet`) e série/número do DPS. Se algo diverge:
- a nota NÃO é autorizada, o XML não é guardado e nenhum e-mail sai;
- a nota vai (ou fica) em `manual_review` com o código `DPS_NUMBER_USED_BY_OTHER_NFSE` e uma mensagem que diz qual é a outra nota (número, data e valor);
- a varredura não pergunta de novo por ela; "Tentar de novo" é recusado (`reason: dps_used_by_other_nfse`), porque o mesmo número seria recusado (E0014) ou traria a outra nota de novo;
- "Descartar" consulta o portal, confirma que o DPS é de outra nota e marca esta como `rejected` (crédito devolvido), mantendo o código.
- Depois, a venda é emitida de novo como uma nota nova ("Duplicar" no painel ou `nfse_repeat` no MCP), que recebe outro número. Antes, confira "Numeração das notas" na página da empresa: o Corvo nunca muda a numeração sozinho.
- Uma nota que não dá para ler fica em revisão com `PORTAL_NFSE_UNVERIFIED` (fale com o suporte). O portal já mostrou uma nota para esse número, então uma resposta "não encontrada" depois disso não encerra nem reenvia a nota.

**Número já usado (E0014).** Se o governo diz que o número já virou nota, essa nota pode ser a própria. O Corvo guarda o código `DPS_REGISTRATION_UNCONFIRMED` e só consulta: não reenvia, não troca o número, não rejeita e não devolve o crédito.
- A consulta mostra a nota desta venda: ela é autorizada. Mostra outra nota: no primeiro envio, a venda sai com o próximo número livre; depois de qualquer envio sem resposta, `manual_review` com `DPS_NUMBER_USED_BY_OTHER_NFSE`.
- A consulta não mostra nada ou falha: novas consultas e, esgotadas as tentativas, `manual_review`. A varredura continua consultando, mas o fim automático e o "Descartar" não encerram a nota enquanto a consulta não mostrar de quem é o número. Confira no portal do governo pelo CNPJ, série e número. Se ela nunca se esclarecer, veja "Encerrar sem confirmação".
- A troca automática de número só acontece quando o E0014 vem no primeiro envio da nota e o portal mostra que o número é de outra. Depois de qualquer envio sem resposta, trocar o número depende de uma pessoa ("Tentar de novo" em `DPS_NUMBER_USED_BY_OTHER_NFSE`).

**Encerrar sem confirmação (só o administrador da plataforma).** É a saída para a nota que fica em `manual_review` com `DPS_REGISTRATION_UNCONFIRMED` e que a consulta nunca esclarece. Fica em Admin > "Precisa de atenção" > "Notas que o portal não esclarece". O escritório, a chave de API e o MCP não têm essa ação.
1. Procure a nota no portal do governo pelo CNPJ, série e número que a tela mostra. **Se ela estiver lá, não encerre**: a venda ficaria com duas notas quando fosse emitida de novo.
2. O botão só aparece 24 horas depois de a nota entrar em revisão. O último envio também precisa ter 24 horas.
3. Marque que conferiu e escreva o motivo. O cliente vê o motivo no histórico da nota, então não escreva nele dados de outra pessoa.
4. O sistema consulta o portal mais uma vez. Se a nota aparecer, vale o resultado dela: autorizada, se for desta venda, ou `DPS_NUMBER_USED_BY_OTHER_NFSE`, se for de outra. Se o portal falhar ou não responder com clareza, nada muda e a mensagem da nota diz o motivo.
5. Encerrada, a nota fica `rejected` com `CLOSED_WITHOUT_CONFIRMATION`. O crédito volta uma vez e o número não é usado de novo. Só então emita a venda de novo, se precisar.

Quem pediu, quando e por quê fica em Admin > Histórico (`invoice_close_requested`). A linha do tempo da nota guarda a data e o motivo.

**Se a nota encerrada aparecer depois.** O sistema a procura uma vez por dia durante 180 dias (`ClosedInvoiceCheckScheduler`, 06:50) e também a reconhece quando ela chega pelos documentos que o portal envia à empresa. Ela volta a valer como `authorized`, com XML e PDF, sem cobrar crédito de novo e sem enviar e-mail ao cliente. O escritório e os endereços de `OPS_ALERT_EMAILS` recebem um aviso. Se a venda já tiver outra nota, confira as duas e cancele a que sobrar.

**Envio sem resposta.** Depois de um envio com resultado desconhecido, só o portal encerra a nota:
- a consulta usa o Id do DPS como ele foi enviado (guardado na nota), mesmo que o município ou outro dado da empresa mude depois;
- uma recusa recebida em um reenvio não rejeita a nota: ela segue nas novas consultas e, esgotadas as tentativas, vai para `manual_review` com o motivo da recusa;
- "não encontrada" só encerra a nota 1 hora depois do último envio. Antes disso, "Descartar" responde que a consulta pode estar atrasada;
- a recusa clara no primeiro envio continua rejeitando na hora, com o crédito devolvido.

**Logs.** Cada tentativa de reconciliação e cada checagem da varredura gera um log `Fiscal reconciliation attempt` com `invoiceId`, `dpsId`, `outcome` (`authorized`, `not_found`, `pending`, `rejected`, `timeout`, `error`, `manual_review`), `attempt`, `nextDelayMs`, `source` (`manual_review_sweep` na varredura) e um `reason` curto, sem XML. Procure por esse texto para saber o que o portal respondeu.

**O que fazer com notas que continuam em revisão.**
1. Veja os logs da nota. Se o portal responde `not_found` de forma consistente, o DPS provavelmente nunca foi registrado.
2. `POST /invoices/review` com `action: retry` (reenvia com o mesmo DPS; o provedor consulta o portal antes de enviar, então não duplica) ou `action: discard` (só rejeita e devolve o crédito se o portal confirmar que o DPS nunca existiu).
3. Nunca crie outra nota para o mesmo serviço antes de resolver esta.

## Cancelamento de NFS-e sem confirmação do portal

**Como aparece.** A nota fica em `cancelling` com o código `CANCELLATION_UNCONFIRMED`. As tentativas acabaram e o pedido pode ter chegado ao portal, então a nota pode já estar cancelada lá.

**O que o sistema faz.** De hora em hora (`UnconfirmedCancellationScheduler`) envia de novo o mesmo evento, que o portal só registra uma vez:
- o portal aceita, ou diz que o evento já existe: a nota vira `cancelled`, com o webhook `nfse.invoice.cancelled`. O mesmo acontece se o cancelamento aparecer na leitura dos documentos do portal;
- o portal recusa: o sistema consulta o evento. Se ele existe, `cancelled`. Se o portal responde que não existe, 1 hora ou mais depois do último envio sem resposta, a nota volta a `authorized` com o motivo da recusa;
- qualquer outra resposta: nada muda.

**O que continua igual.** Uma recusa clara no primeiro envio, ou um pedido que com certeza não foi registrado (certificado indisponível, sem conexão, limite de chamadas), devolve a nota a `authorized` com o motivo, e o cancelamento pode ser pedido de novo.

**O que fazer.** Consulte a nota no portal do governo pela chave de acesso. Não emita outra nota para a mesma venda enquanto o cancelamento não for confirmado. Uma nota que tem outro evento no portal (recusa E0840) continua em `cancelling` até o cancelamento aparecer lá.
