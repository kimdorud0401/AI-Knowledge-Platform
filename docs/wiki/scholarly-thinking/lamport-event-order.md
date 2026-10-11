---
title: "램포트: 시각보다 사건의 순서를 먼저 정의하기"
domain: "scholarly_thinking"
concepts: ["레슬리 램포트","컴퓨터·정보","부분 순서","논리 시계","사건","happens-before"]
keywords: ["램포트: 시각보다 사건의 순서를 먼저 정의하기","레슬리 램포트","컴퓨터·정보","부분 순서","논리 시계","사건","happens-before"]
sources: ["Leslie Lamport: Time, Clocks, and the Ordering of Events in a Distributed System (1978)"]
---

# 램포트: 시각보다 사건의 순서를 먼저 정의하기

## 개요

레슬리 램포트의 1978년 논문은 분산 시스템에서 사건의 앞뒤 관계를 부분 순서로 정의하고 논리 시계와 연결한다.

## 핵심 설명

- 같은 프로세스의 순서와 메시지 송수신은 happens-before 관계를 만든다. 서로 비교할 수 없는 사건도 있으며 논리 시계는 이 제약을 보존하도록 만든다.
- 탐구 방식으로 읽을 수 있는 점은 하나의 전역 시계가 있다는 가정을 먼저 의심하고 필요한 관계를 명시하는 것이다. 논리 시각의 대소만으로 원인 관계를 역으로 증명하지 않는다.

## 예시와 적용

편집자의 적용 예시(가상): 가상 기록에서 요청을 보낸 사건과 받은 사건은 연결하되, 통신이 없던 두 사건의 원인 관계는 시간 숫자만으로 확정하지 않는다.

## 적용 조건과 쟁점

논리 시계는 물리적 경과 시간을 재는 시계가 아니다. 타임스탬프가 작다는 이유만으로 실제 원인이나 전체 동시성 관계를 판단하지 않는다.

## 주요 개념

레슬리 램포트 · 컴퓨터·정보 · 부분 순서 · 논리 시계 · 사건 · happens-before

## 추천 읽기 순서

편집자가 제안한 순서다. 필수 선수 관계나 인과 관계를 뜻하지 않는다. 자료의 조사일과 현재 적용 조건은 각 문서의 참고 자료에서 확인한다.

1. [분산 시스템·복제·부분 장애](../computer-ai-foundations/distributed-systems.md) — 여러 컴퓨터가 협력할 때의 조건과 사건 순서를 함께 읽는다.

## 함께 읽기

[아인슈타인: 기준계를 바꿔도 성립하는 법칙](./einstein-invariants.md) · [펄: 관찰·개입·인과 가정 구분하기](./pearl-causal-assumptions.md)

## 참고 자료

- [Leslie Lamport: Time, Clocks, and the Ordering of Events in a Distributed System (1978)](https://www.microsoft.com/en-us/research/uploads/prod/2016/12/Time-Clocks-and-the-Ordering-of-Events-in-a-Distributed-System.pdf) — 원논문 PDF: 사건의 부분 순서, 논리 시계, 전순서 구성.

조사일: 2026-10-11. 공개 자료의 사실·개념을 바탕으로 새로 작성한 한국어 기초 안내다. 예시는 별도 표시가 없는 한 설명용 가상 사례다. 참고 링크는 해당 논의의 출처이며, 독립 사실 검증 완료를 뜻하지 않는다. 함께 읽기는 편집상 연결이며 영향·인과 관계를 주장하지 않는다.
