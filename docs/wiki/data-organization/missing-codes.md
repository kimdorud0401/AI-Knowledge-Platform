---
title: "결측 코드와 계산 제외"
domain: "data_organization"
concepts: ["결측 코드","변환 규칙","원자료"]
keywords: ["결측 코드와 계산 제외","결측 코드","변환 규칙","원자료"]
sources: ["Data Carpentry: Formatting problems"]
---

# 결측 코드와 계산 제외

## 개요

특수 숫자로 결측을 기록했다면 계산 전 명시적으로 해석한다.

## 핵심 설명

- -999 같은 값이 평균에 섞이지 않도록 정리한다.
- 원래 코드와 정리 규칙을 보존한다.

## 예시와 적용

가상 센서 오류 코드 -999는 수치가 아닌 결측으로 해석하고 사유를 적는다.

## 적용 조건과 쟁점

결측을 모두 0으로 바꾸면 분석 결과가 달라진다.

## 주요 개념

결측 코드 · 변환 규칙 · 원자료

## 함께 읽기

[결측값과 0](./missing-zero.md) · [원자료와 작업 사본](./raw-data.md)

## 참고 자료

- [Data Carpentry: Formatting problems](https://datacarpentry.github.io/spreadsheet-ecology-lesson/instructor/02-common-mistakes.html) — 결측값, 단위, 필드 이름, 메타데이터, 셀 서식

조사일: 2026-10-11. 공개 자료의 사실·개념을 바탕으로 새로 작성한 한국어 기초 안내다. 예시는 별도 표시가 없는 한 설명용 가상 사례다. 참고 링크는 해당 논의의 출처이며, 독립 사실 검증 완료를 뜻하지 않는다. 함께 읽기는 편집상 연결이며 영향·인과 관계를 주장하지 않는다.
