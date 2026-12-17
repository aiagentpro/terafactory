# Terafactory

<p align="center">
  <a href="../../README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.ko.md">한국어</a> ·
  <b>Deutsch</b> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.pt-BR.md">Português (Brasil)</a>
</p>

> Gekürzte Übersetzung der englischen README. Bei Abweichungen gilt die [englische Fassung](../../README.md).

**Eine autonome Software-Fabrik für reguliertes Engineering, die auf Ihren eigenen Rechnern läuft.**
Lassen Sie Ihren Coding-Agenten nicht seine eigenen Hausaufgaben benoten.

Terafactory holt Tickets aus einem Tracker (GitHub, Jira oder Linear), gibt jedem Ticket einen eigenen Arbeitsbereich, führt darin Ihren Coding-Agenten aus (Claude Code, Codex, OpenCode), veröffentlicht die Änderung als Pull Request und zertifiziert sie anhand von Nachweisen: typisierte Gates, unabhängige Holdout-Tests, ein signiertes Zertifikat und ein Herkunftsnachweis für jeden Versuch.

![Terafactory floor](../images/floor-board.png)

## Für reguliertes Engineering

- Das Zertifikat nennt jedes Akzeptanzkriterium und die Prüfung oder den Test dazu.
- Es hält fest, welche Sitzung gebaut und welche geprüft hat; die bauende Sitzung sieht die Holdout-Tests nicht. Ist keine Unabhängigkeit belegt, steht dort `self-certified`.
- Die Richtlinie wird vom Standard-Branch gelesen, nie aus der geprüften Änderung.
- Signatur und Nachweis-Hashes lassen sich offline prüfen.
- Freigaben nach Rolle; Baseline-Ausnahmen mit zwei Personen.
- Die Aufzeichnungen bleiben in Ihrem Repository und auf Ihren Rechnern.

**Was es nicht leistet:** Terafactory ist Alpha-Software. Es ist gegen keine Vorschrift oder Norm validiert oder zertifiziert, diese Edition enthält kein Regulierungspaket, und sein Einsatz allein macht keinen Prozess konform. `CERTIFIED` ist nie eine Produktionsfreigabe.

## In einer Minute ausprobieren

Kein Konto, kein API-Schlüssel, keine Modellkosten. Benötigt Node 20.6+ und git.

```bash
git clone https://github.com/aiagentpro/terafactory && cd terafactory
npm ci && npm run demo
```

Der Agent in der Demo ist ein Skript, der Fehler eingeschlossen; Ablauf, Gates und Signatur sind echt. Der erste Versuch besteht seine eigenen Tests und wird von den verborgenen Tests abgelehnt, der zweite wird zertifiziert.

![npm run demo](../demo.gif)

## Mehr lesen

- [Schnellstart](../quickstart.md)
- [FAQ](../faq.md)
- [Begriffe](../concepts.md)
- [Sicherheit](../../SECURITY.md)

Die offene Edition steht unter Apache-2.0.
