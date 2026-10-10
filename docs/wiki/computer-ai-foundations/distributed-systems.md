---
title: "분산 시스템·복제·부분 장애"
domain: "computer_ai_foundations"
concepts: ["분산 시스템","복제","부분 장애"]
keywords: ["분산 시스템·복제·부분 장애","분산 시스템","복제","부분 장애"]
sources: ["Google: The Google File System"]
---

# 분산 시스템·복제·부분 장애

## 개요

분산 시스템은 여러 구성 요소가 통신하며 일부가 실패한 상태에서도 동작해야 한다.

## 핵심 설명

- 복제는 가용성을 높이지만 일관성 관리가 추가로 필요하다.
- 네트워크 지연 때문에 실패와 느린 응답을 즉시 구별하기 어렵다.

## 예시와 적용

파일 사본을 여러 서버에 두고 장애 후 다른 사본으로 읽는다.

## 적용 조건과 쟁점

GFS의 설계 선택을 모든 저장 시스템에 그대로 적용하지 않는다.

## 주요 개념

분산 시스템 · 복제 · 부분 장애

## 함께 읽기

[백업·복구·복원 검증](./backup-restore.md) · [HTTP 요청·응답·멱등성](./http.md)

## 참고 자료

- [Google: The Google File System](https://research.google/pubs/the-google-file-system/) — 2003 paper: replication, component failures and consistency

조사일: 2026-10-10. 공개 자료의 사실·개념을 바탕으로 새로 작성한 한국어 기초 안내다. 예시는 별도 표시가 없는 한 설명용 가상 사례다. 참고 링크는 해당 논의의 출처이며, 독립 사실 검증 완료를 뜻하지 않는다. 함께 읽기는 편집상 연결이며 영향·인과 관계를 주장하지 않는다.
