# Terafactory

<p align="center">
  <a href="../../README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.ko.md">한국어</a> ·
  <a href="README.de.md">Deutsch</a> ·
  <a href="README.es.md">Español</a> ·
  <b>Português (Brasil)</b>
</p>

> Tradução resumida do README em inglês. Em caso de divergência, vale a [versão em inglês](../../README.md).

**Uma fábrica de software autônoma para engenharia regulada, executada nas suas próprias máquinas.**
Não deixe seu agente de código corrigir a própria prova.

O Terafactory busca tickets em um rastreador (GitHub, Jira ou Linear), dá a cada um seu próprio espaço de trabalho, executa nele o seu agente de código (Claude Code, Codex, OpenCode), publica a mudança como pull request e a certifica com evidências: gates tipados, testes reservados independentes, um certificado assinado e um registro de procedência de cada tentativa.

![Terafactory floor](../images/floor-board.png)

## Para engenharia regulada

- O certificado lista cada critério de aceitação e a verificação ou o teste que o sustenta.
- Registra qual sessão construiu e qual inspecionou; quem constrói não vê os testes reservados. Sem independência comprovada, o rótulo é `self-certified`.
- A política é lida da branch padrão, nunca da mudança avaliada.
- A assinatura e os hashes das evidências são verificados offline.
- Aprovações por papel e exceções de linha de base que exigem duas pessoas.
- Os registros ficam no seu repositório e nas suas máquinas.

**O que ele não faz:** o Terafactory é um software alfa. Não é validado nem certificado segundo nenhuma regulamentação ou norma, esta edição não traz pacotes regulatórios e usá-lo, por si só, não torna um processo conforme. `CERTIFIED` nunca é aprovação para produção.

## Teste em um minuto

Sem conta, sem chave de API e sem custo de modelo. Requer Node 20.6+ e git.

```bash
git clone https://github.com/aiagentpro/terafactory && cd terafactory
npm ci && npm run demo
```

O agente da demonstração é um script, inclusive o erro; o ciclo, os gates e a assinatura são reais. A primeira tentativa passa nos próprios testes e é recusada pelos testes ocultos; a segunda é certificada.

![npm run demo](../demo.gif)

## Saiba mais

- [Início rápido](../quickstart.md)
- [Perguntas frequentes](../faq.md)
- [Conceitos](../concepts.md)
- [Segurança](../../SECURITY.md)

A edição aberta é licenciada sob Apache-2.0.
