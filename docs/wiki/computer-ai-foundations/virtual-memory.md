---
title: "가상 메모리·페이지·캐시"
domain: "computer_ai_foundations"
concepts: ["가상 메모리","페이지","페이지 캐시"]
keywords: ["가상 메모리·페이지·캐시","가상 메모리","페이지","페이지 캐시"]
sources: ["Linux Kernel: Memory Management Concepts"]
---

# 가상 메모리·페이지·캐시

## 개요

가상 메모리는 프로그램의 주소 공간과 물리 메모리 배치를 분리한다.

## 핵심 설명

- 페이지 단위 매핑으로 메모리 접근과 보호를 관리한다.
- 페이지 캐시는 파일 접근을 빠르게 하지만 최신성과 메모리 사용을 고려한다.

## 예시와 적용

큰 파일을 읽을 때 일부 페이지가 메모리에 캐시될 수 있다.

## 적용 조건과 쟁점

가상 주소 공간이 크다고 실제 물리 메모리가 충분한 것은 아니다.

## 주요 개념

가상 메모리 · 페이지 · 페이지 캐시

## 함께 읽기

[운영체제와 자원 격리](./operating-systems.md) · [운영체제와 자원 격리](./operating-systems.md)

## 참고 자료

- [Linux Kernel: Memory Management Concepts](https://www.kernel.org/doc/html/latest/admin-guide/mm/concepts.html) — Virtual memory, pages and page cache

조사일: 2026-10-10. 공개 자료의 사실·개념을 바탕으로 새로 작성한 한국어 기초 안내다. 예시는 별도 표시가 없는 한 설명용 가상 사례다. 참고 링크는 해당 논의의 출처이며, 독립 사실 검증 완료를 뜻하지 않는다. 함께 읽기는 편집상 연결이며 영향·인과 관계를 주장하지 않는다.
