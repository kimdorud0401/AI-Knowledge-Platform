---
title: "프로세스·스케줄링·동시성"
domain: "computer_ai_foundations"
concepts: ["프로세스","스케줄링","동시성"]
keywords: ["프로세스·스케줄링·동시성","프로세스","스케줄링","동시성"]
sources: ["MIT: xv6 Operating System Book, rev5"]
---

# 프로세스·스케줄링·동시성

## 개요

프로세스는 실행 상태와 자원을 가진 프로그램의 실행 단위다.

## 핵심 설명

- 스케줄러는 실행 가능한 작업에 CPU 시간을 배분한다.
- 공유 상태를 동시에 바꾸는 작업에는 동기화가 필요하다.

## 예시와 적용

두 작업이 같은 문서 버전을 수정할 때 잠금이나 버전 검사를 사용한다.

## 적용 조건과 쟁점

동시 실행 가능성과 여러 CPU의 실제 병렬 실행을 구분한다.

## 주요 개념

프로세스 · 스케줄링 · 동시성

## 함께 읽기

[운영체제와 자원 격리](./operating-systems.md) · [트랜잭션·커밋·롤백](./transactions.md)

## 참고 자료

- [MIT: xv6 Operating System Book, rev5](https://pdos.csail.mit.edu/6.1810/2025/xv6/book-riscv-rev5.pdf) — Chapters 1, 2, 7, 8: OS interfaces, isolation, scheduling, file systems

조사일: 2026-10-10. 공개 자료의 사실·개념을 바탕으로 새로 작성한 한국어 기초 안내다. 예시는 별도 표시가 없는 한 설명용 가상 사례다. 참고 링크는 해당 논의의 출처이며, 독립 사실 검증 완료를 뜻하지 않는다. 함께 읽기는 편집상 연결이며 영향·인과 관계를 주장하지 않는다.
