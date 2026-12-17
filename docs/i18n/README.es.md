# Terafactory

<p align="center">
  <a href="../../README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.ko.md">한국어</a> ·
  <a href="README.de.md">Deutsch</a> ·
  <b>Español</b> ·
  <a href="README.pt-BR.md">Português (Brasil)</a>
</p>

> Traducción resumida del README en inglés. Si difieren, prevalece la [versión en inglés](../../README.md).

**Una fábrica de software autónoma para ingeniería regulada, que se ejecuta en sus propias máquinas.**
No deje que su agente de código corrija su propio examen.

Terafactory toma tickets de un gestor (GitHub, Jira o Linear), da a cada uno su propio espacio de trabajo, ejecuta en él su agente de código (Claude Code, Codex, OpenCode), publica el cambio como pull request y lo certifica con evidencias: controles tipados, pruebas reservadas independientes, un certificado firmado y un registro de procedencia de cada intento.

![Terafactory floor](../images/floor-board.png)

## Para ingeniería regulada

- El certificado enumera cada criterio de aceptación y la comprobación o prueba que lo respalda.
- Registra qué sesión construyó y cuál inspeccionó; quien construye no ve las pruebas reservadas. Si no se acredita la independencia, se indica `self-certified`.
- La política se lee de la rama principal, nunca del cambio evaluado.
- La firma y los hashes de las evidencias se verifican sin conexión.
- Aprobaciones por rol y excepciones de línea base que requieren dos personas.
- Los registros permanecen en su repositorio y sus máquinas.

**Lo que no hace:** Terafactory es software alfa. No está validado ni certificado frente a ninguna normativa o estándar, esta edición no incluye paquetes regulatorios y usarlo no hace por sí solo que un proceso sea conforme. `CERTIFIED` nunca es una aprobación para producción.

## Pruébelo en un minuto

Sin cuenta, sin clave de API y sin coste de modelos. Requiere Node 20.6+ y git.

```bash
git clone https://github.com/aiagentpro/terafactory && cd terafactory
npm ci && npm run demo
```

El agente de la demo es un script, error incluido; el ciclo, los controles y la firma son reales. El primer intento supera sus propias pruebas y las pruebas ocultas lo rechazan; el segundo queda certificado.

![npm run demo](../demo.gif)

## Más información

- [Inicio rápido](../quickstart.md)
- [Preguntas frecuentes](../faq.md)
- [Conceptos](../concepts.md)
- [Seguridad](../../SECURITY.md)

La edición abierta tiene licencia Apache-2.0.
