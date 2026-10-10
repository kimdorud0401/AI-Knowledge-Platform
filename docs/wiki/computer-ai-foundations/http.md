---
title: "HTTP 요청·응답·멱등성"
domain: "computer_ai_foundations"
concepts: ["HTTP","상태 코드","멱등성"]
keywords: ["HTTP 요청·응답·멱등성","HTTP","상태 코드","멱등성"]
sources: ["IETF RFC 9110: HTTP Semantics"]
---

# HTTP 요청·응답·멱등성

## 개요

HTTP는 자원과 메서드·상태 코드를 통해 요청과 응답의 의미를 정한다.

## 핵심 설명

- GET은 안전한 조회 의미를 가지며 PUT·DELETE는 멱등 의미를 갖는다.
- 멱등성은 같은 요청 반복의 의도된 효과를 기준으로 한다.

## 예시와 적용

응답을 잃은 문서 등록은 중복을 막는 키를 이용해 재시도한다.

## 적용 조건과 쟁점

모든 POST를 아무 조건 없이 재시도하지 않는다.

## 주요 개념

HTTP · 상태 코드 · 멱등성

## 함께 읽기

[TCP와 신뢰성 있는 바이트 전송](./tcp.md) · [트랜잭션·커밋·롤백](./transactions.md)

## 참고 자료

- [IETF RFC 9110: HTTP Semantics](https://www.rfc-editor.org/rfc/rfc9110.html) — 9, 15: methods and status codes

조사일: 2026-10-10. 공개 자료의 사실·개념을 바탕으로 새로 작성한 한국어 기초 안내다. 예시는 별도 표시가 없는 한 설명용 가상 사례다. 참고 링크는 해당 논의의 출처이며, 독립 사실 검증 완료를 뜻하지 않는다. 함께 읽기는 편집상 연결이며 영향·인과 관계를 주장하지 않는다.
