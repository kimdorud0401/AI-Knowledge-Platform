# 시간·장소·수량 표현 출처 색인

조사일: 2026-10-11. 기관·표준 문서 또는 전문 학술 개설의 해당 논의를 확인했다. 원문 전문·도표·문제는 재배포하지 않는다. 시간 표현은 W3C 2017 권고와 IETF를 구분해 참고했다. SI는 BIPM의 2026 갱신판을 사용한다. 추가 스키마는 이 표준들의 완전한 구현이나 자동 시간·좌표 계산기를 뜻하지 않는다.

- [W3C: OWL-Time Recommendation, 2017](https://www.w3.org/TR/2017/REC-owl-time-20171019/) — 시점·기간·시작과 끝·시간 관계
  사용 문서: [시점과 기간의 구분](./instant-interval.md) · [기간의 시작·끝과 경계](./interval-boundaries.md) · [선후·겹침·포함 관계](./temporal-order.md) · [날짜의 정밀도와 불명확한 시점](./date-precision.md) · [경과 시간과 달력상의 기간](./duration-calendar.md) · [사건의 시간·장소·수량 연결](./event-context.md)
- [IETF: RFC 3339 Internet Timestamps](https://www.rfc-editor.org/rfc/rfc3339) — 4–5: 날짜·시각·UTC 오프셋
  사용 문서: [시간대가 명시된 시각](./timestamp-offset.md)
- [IETF: RFC 5545 iCalendar](https://www.rfc-editor.org/rfc/rfc5545) — DATE-TIME·TZID·DTSTART·DTEND·RRULE
  사용 문서: [기간의 시작·끝과 경계](./interval-boundaries.md) · [지역 시간대와 일광절약시간](./timezone-rules.md) · [경과 시간과 달력상의 기간](./duration-calendar.md) · [반복 일정과 예외](./recurring-events.md)
- [Schema.org: Place](https://schema.org/Place) — 장소·주소·좌표·포함 장소
  사용 문서: [장소·주소·표시 이름](./place-address.md) · [장소의 포함 관계](./place-containment.md) · [좌표와 위치의 기준](./coordinates.md) · [사건의 시간·장소·수량 연결](./event-context.md)
- [Schema.org: QuantitativeValue](https://schema.org/QuantitativeValue) — value·minValue·maxValue·unitCode·unitText
  사용 문서: [물리량·수치·단위](./quantity-value-unit.md) · [수치 범위와 허용 조건](./range-tolerance.md) · [사건의 시간·장소·수량 연결](./event-context.md)
- [BIPM: SI Brochure, 9판, 2026 갱신](https://www.bipm.org/en/publications/si-brochure) — 물리량·단위·접두어·양의 값 표기
  사용 문서: [물리량·수치·단위](./quantity-value-unit.md) · [단위 변환과 차원](./unit-conversion.md)
