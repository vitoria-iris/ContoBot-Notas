# Versões do ContoBot Notas

| Branch | O que é | Quem usa |
|---|---|---|
| `estavel` | O que já foi testado e aprovado | Os clientes e quem instala no próprio servidor (padrão) |
| `main` | Todas as atualizações, conforme ficam prontas (versão contínua) | O ambiente de teste e quem pedir |

## Instalar
- Estável: `git clone --branch estavel https://github.com/vitoria-iris/ContoBot-Notas.git`
- Contínua, que pode ter erros: o mesmo comando com `--branch main`.

Não volte da contínua para a estável antes de a estável alcançar a versão instalada: o banco pode já ter mudado.

## Promover para a estável
1. Teste a `main` no ambiente de teste, que tem banco próprio e emite só em homologação.
2. `scripts/promover-estavel.sh` mostra o que vai mudar para os clientes. Não altera nada.
3. Com o ok da Vitória e um backup do banco: `scripts/promover-estavel.sh --confirmar`.
4. Na Guara, API, worker, site, calculadora e documentos seguem a `estavel` e publicam juntos. Confira os cinco.

## Correção urgente
Branch a partir da `estavel`, correção na `estavel` e, em seguida, na `main`. O script recusa a próxima promoção
enquanto a `main` não tiver a correção.

## Voltar atrás
Voltar o código não desfaz mudança no banco. Migração só acrescenta: não apague nem renomeie coluna que a versão
estável anterior ainda usa.
