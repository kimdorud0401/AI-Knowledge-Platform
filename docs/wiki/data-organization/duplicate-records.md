---
title: "중복 기록 확인"
domain: "data_organization"
concepts: ["중복","식별자","재측정"]
keywords: ["중복 기록 확인","중복","식별자","재측정"]
sources: ["Hadley Wickham: Tidy Data","Data Carpentry: Quality control"]
---

# 중복 기록 확인

## 개요

같은 값이 두 번 나온 이유를 식별자와 수집 조건으로 확인한다.

## 핵심 설명

- 동일 대상의 재측정은 정상적인 별도 기록일 수 있다.
- 중복 제거 기준과 제외 목록을 남긴다.

## 예시와 적용

가상 주문 ID가 두 번 나온 경우 수정 이력인지 중복 전송인지 확인한다.

## 적용 조건과 쟁점

값이 같다는 이유만으로 행을 삭제하지 않는다.

## 주요 개념

중복 · 식별자 · 재측정

## 함께 읽기

[한 행에 한 관측](./observation-row.md) · [정리 작업의 이력](./change-log.md)

## 참고 자료

- [Hadley Wickham: Tidy Data](https://www.jstatsoft.org/article/view/v059i10) — 변수·관측·관측 단위별 표 구성
- [Data Carpentry: Quality control](https://datacarpentry.github.io/spreadsheet-ecology-lesson/instructor/04-quality-control.html) — 입력 검증과 정렬을 통한 오류 점검

조사일: 2026-10-11. 공개 자료의 사실·개념을 바탕으로 새로 작성한 한국어 기초 안내다. 예시는 별도 표시가 없는 한 설명용 가상 사례다. 참고 링크는 해당 논의의 출처이며, 독립 사실 검증 완료를 뜻하지 않는다. 함께 읽기는 편집상 연결이며 영향·인과 관계를 주장하지 않는다.
