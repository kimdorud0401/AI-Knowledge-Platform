---
title: "해시 테이블과 충돌"
domain: "computer_ai_foundations"
concepts: ["해시 테이블","충돌","부하율"]
keywords: ["해시 테이블과 충돌","해시 테이블","충돌","부하율"]
sources: ["MIT 6.006: Hashing with Chaining"]
---

# 해시 테이블과 충돌

## 개요

해시 테이블은 키를 해시값에 따라 배치해 빠른 조회를 돕는다.

## 핵심 설명

- 서로 다른 키가 같은 위치로 가는 충돌은 반드시 처리한다.
- 평균 조회 성능은 해시 함수·부하율·입력 조건에 의존한다.

## 예시와 적용

문서 ID에서 메타데이터를 찾는 사전을 구성한다.

## 적용 조건과 쟁점

해시값의 일치만으로 내용의 동일성을 단정하지 않는다.

## 주요 개념

해시 테이블 · 충돌 · 부하율

## 함께 읽기

[리스트·스택·큐](./lists-stacks-queues.md) · [데이터베이스 색인과 조회 비용](./indexes.md)

## 참고 자료

- [MIT 6.006: Hashing with Chaining](https://ocw.mit.edu/courses/6-006-introduction-to-algorithms-fall-2011/resources/mit6_006f11_lec08/) — Lecture 8: collisions and chaining

조사일: 2026-10-10. 공개 자료의 사실·개념을 바탕으로 새로 작성한 한국어 기초 안내다. 예시는 별도 표시가 없는 한 설명용 가상 사례다. 참고 링크는 해당 논의의 출처이며, 독립 사실 검증 완료를 뜻하지 않는다. 함께 읽기는 편집상 연결이며 영향·인과 관계를 주장하지 않는다.
