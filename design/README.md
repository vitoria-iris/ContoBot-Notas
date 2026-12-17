# Design system do ContoBot

Identidade visual do ContoBot, a mesma do app ContBot. A fonte de verdade é o arquivo `contbot.pen` (abre no Pencil).
Aqui ficam os tokens em CSS, a marca e as regras de uso, para o ContoBot Notas ficar igual ao resto da família.

## O que tem aqui

| Caminho | O que é |
|---|---|
| `contbot.pen` | O design completo (telas, componentes, variáveis `cb-*`, temas claro e escuro). |
| `tokens.css` | Os tokens em CSS: cores, raios e fontes, nos dois temas (`data-theme="light"` e `"dark"`). |
| `marca/contbot.svg` | Logo oficial: o arco-íris com dois olhos. |
| `marca/favicon.svg` | Versão pequena do logo, para aba do navegador e ícones. |
| `mascotes/arco-iris/` | Arte do mascote arco-íris, em PNG. |
| `../web/app/contobot-theme.css` e `contobot-tokens.css` | Ponte para o Tailwind do painel (ainda não ligada; instruções no arquivo). O `contobot-tokens.css` é cópia de `tokens.css`: mantenha os dois iguais. |
| `../web/public/brand-contobot/` | Cópia do logo e do favicon para o painel usar. |

## Regras de uso

**Cor.** Verde-azulado (`--cb-primaria`) para a ação principal e para o que está escolhido. Cinzas frios para o fundo e as
superfícies. Estados com `--cb-sucesso`, `--cb-alerta` e `--cb-erro`, sempre junto de ícone ou palavra, nunca só a cor.
Texto sobre a cor primária usa `--cb-primaria-tinta`, nunca branco ou preto escolhido na mão.
As cores de feltro dos mascotes (`--cb-m-*`) são cores de identidade, para mascotes e destaques pequenos. Não pinte botões nem fundos com elas.

**Tema.** Claro e escuro, pela troca de `data-theme` no `<html>`. O claro é o primeiro. Os dois usam os mesmos nomes de token.

**Forma.** Superfícies chapadas, sem vidro, sem brilho e sem sombra pesada. A borda é uma linha (`--cb-linha`).
Raios: `--cb-r-p` 6px (campos pequenos), `--cb-r-m` 10px (botões e campos), `--cb-r-g` 14px (cartões),
`--cb-r-pilula` para chips e etiquetas.

**Tipo.** Títulos em Plus Jakarta Sans; textos em Inter; código e números de máquina em JetBrains Mono. Os três estão
disponíveis como pacotes `@fontsource-variable/*` (instale no painel antes de ligar o tema).

**Logo.** Use o arco-íris (`marca/contbot.svg`) com o nome "ContoBot" ao lado. Abaixo de 24px, só o `favicon.svg`.

**Voz.** Português do Brasil, frases curtas, voz ativa, sem exclamação e sem emoji na interface. Botões começam com verbo e
dizem o que acontece: "Emitir nota", "Cadastrar empresa", "Baixar XML". Nunca "OK" sozinho. Erros dizem o que houve e como resolver.

## Origem

Copiado do repositório `vitoria-iris/ContBot-privado` (pastas `design/`, `packages/ui/src/styles/dougbot-tokens.css`
e `apps/web/public/`), em 17/12/2026. Se o design mudar lá, atualize aqui os mesmos arquivos.
