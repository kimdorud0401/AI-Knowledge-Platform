---
title: "프롬프트 주입과 자료의 신뢰 경계"
domain: "computer_ai_foundations"
concepts: ["프롬프트 주입","신뢰 경계","도구 권한"]
keywords: ["프롬프트 주입과 자료의 신뢰 경계","프롬프트 주입","신뢰 경계","도구 권한"]
sources: ["Greshake et al.: Indirect Prompt Injection, 2023","NIST SP 800-53 Rev.5"]
---

# 프롬프트 주입과 자료의 신뢰 경계

## 개요

외부 자료에 든 지시가 시스템의 원래 목적과 권한을 바꾸도록 유도할 수 있다.

## 핵심 설명

- 간접 주입은 검색 문서나 웹페이지 같은 자료 경로를 이용한다.
- 자료 내용과 실행 지시를 구분하고 도구 권한을 제한한다.

## 예시와 적용

매뉴얼 안의 비밀을 전송하라는 문장을 자료로만 취급한다.

## 적용 조건과 쟁점

본문을 필터링하는 조치만으로 모든 주입을 막았다고 단정하지 않는다.

## 주요 개념

프롬프트 주입 · 신뢰 경계 · 도구 권한

## 함께 읽기

[인증·인가·최소 권한](./access-control.md) · [AI 에이전트와 도구 실행](./agents.md)

## 참고 자료

- [Greshake et al.: Indirect Prompt Injection, 2023](https://arxiv.org/abs/2302.12173) — Retrieved data as an attack surface
- [NIST SP 800-53 Rev.5](https://csrc.nist.gov/pubs/sp/800/53/r5/upd1/final) — Access control, identification, authentication and audit families

조사일: 2026-10-10. 공개 자료의 사실·개념을 바탕으로 새로 작성한 한국어 기초 안내다. 예시는 별도 표시가 없는 한 설명용 가상 사례다. 참고 링크는 해당 논의의 출처이며, 독립 사실 검증 완료를 뜻하지 않는다. 함께 읽기는 편집상 연결이며 영향·인과 관계를 주장하지 않는다.
