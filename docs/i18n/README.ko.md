# Terafactory

<p align="center">
  <a href="../../README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="README.ja.md">日本語</a> ·
  <b>한국어</b> ·
  <a href="README.de.md">Deutsch</a> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.pt-BR.md">Português (Brasil)</a>
</p>

> 이 문서는 영문 README의 요약 번역본입니다. 내용이 다르면 [영문판](../../README.md)이 기준입니다.

**규제 산업의 엔지니어링을 위한 자율 소프트웨어 팩토리. 직접 보유한 장비에서 실행합니다.**
코딩 에이전트가 자기 숙제를 채점하게 두지 마세요.

Terafactory는 트래커(GitHub, Jira, Linear)에서 티켓을 가져와 티켓마다 별도 작업 공간을 만들고, 사용 중인 코딩 에이전트(Claude Code, Codex, OpenCode)를 실행합니다. 변경 사항은 풀 리퀘스트로 게시되며 증거를 바탕으로 인증됩니다. 타입이 지정된 게이트, 독립적인 홀드아웃 테스트, 서명된 인증서, 시도별 출처 기록입니다.

![Terafactory floor](../images/floor-board.png)

## 규제 산업을 위한 기능

- 인증 기준과 이를 확인한 검사 또는 테스트가 인증서에 기록됩니다.
- 어느 세션이 구현하고 어느 세션이 검사했는지 기록합니다. 구현 세션은 홀드아웃 테스트를 볼 수 없습니다. 독립성이 확인되지 않으면 `self-certified`로 표시합니다.
- 적용 정책은 기본 브랜치에서 읽으며, 검사 대상 변경에서는 읽지 않습니다.
- 인증서 서명과 증거 해시는 오프라인에서 검증할 수 있습니다.
- 역할별 승인과, 두 사람의 승인이 필요한 기준선 예외가 있습니다.
- 기록은 사용자의 저장소와 장비에 남습니다.

**하지 않는 것:** Terafactory는 알파 소프트웨어입니다. 어떤 규정이나 표준에 대해서도 검증 또는 인증받지 않았고, 이 에디션에는 규제 대응 팩이 포함되지 않으며, 사용하는 것만으로 프로세스가 규정을 준수하게 되지는 않습니다. `CERTIFIED`는 운영 배포 승인이 아닙니다.

## 1분 체험

계정, API 키, 모델 비용이 필요 없습니다. Node 20.6 이상과 git이 필요합니다.

```bash
git clone https://github.com/aiagentpro/terafactory && cd terafactory
npm ci && npm run demo
```

데모의 에이전트는 스크립트이며 의도된 실수까지 포함합니다. 루프, 게이트, 서명은 실제 동작입니다. 첫 번째 시도는 자체 테스트를 통과하지만 숨겨진 테스트에서 거부되고, 두 번째 시도가 통과하여 인증됩니다.

![npm run demo](../demo.gif)

## 더 알아보기

- [빠른 시작](../quickstart.md)
- [FAQ](../faq.md)
- [개념](../concepts.md)
- [보안](../../SECURITY.md)

오픈 에디션은 Apache-2.0 라이선스입니다.
