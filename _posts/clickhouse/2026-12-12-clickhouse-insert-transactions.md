---
title: "ClickHouse 트랜잭션: INSERT 한 번은 어디까지 함께 성공할까?"
description: "단일 블록 INSERT의 원자성과 BEGIN으로 묶는 트랜잭션의 차이, 그리고 실패한 배치를 안전하게 재처리하는 기준을 정리합니다."
tags: [ClickHouse, MergeTree, 트랜잭션, 데이터 엔지니어링]
track: clickhouse
study_order: 10
level: "중급"
study_minutes: 10
short_title: "INSERT와 트랜잭션의 경계"
quick_example: "한 INSERT로 날짜가 다른 두 이벤트를 넣었다. 첫 날짜는 저장됐지만 두 번째 날짜에서 실패할 수 있을까? SQL 문장의 수가 아니라 블록·파티션·샤드 경계를 확인해야 한다."
takeaways:
  - "단일 블록의 원자성과 여러 SQL 문장을 묶는 명시적 트랜잭션은 다른 보장이다."
  - "재시도 전 실제 반영 범위를 확인한다. 원자성·복제·내구성도 구분한다."
reading_route: "INSERT 보장 범위 → BEGIN과의 차이 → 응답 실패 및 재시도"
glossary:
  - term: "원자성(atomicity)"
    definition: "정해진 작업 경계에서 전체가 반영되거나 전혀 반영되지 않는 성질."
  - term: "블록 / 파티션 / 샤드"
    definition: "블록은 처리 묶음, 파티션은 테이블 내 논리적 분할, 샤드는 분산 저장의 분할 단위."
  - term: "명시적 트랜잭션"
    definition: "지원되는 명령을 BEGIN과 COMMIT 또는 ROLLBACK 사이에 묶는 방식. 지원 범위는 버전·엔진에 따라 확인."
---

두 날짜의 이벤트를 **한 번의 INSERT**로 보냈다. 한 날짜만 반영되고 다른 날짜에서 실패할 수 있을까? **그렇다. SQL 문장 하나가 곧 전체 파티션이나 샤드를 가로지르는 트랜잭션은 아니다.** ClickHouse에서 먼저 볼 것은 문장의 개수가 아니라 **데이터가 어디서 나뉘어 저장되는가**다.

## INSERT 자체의 보장과 명시적 트랜잭션은 다르다

<figure class="note-figure">
  <img src="{{ '/assets/diagrams/clickhouse-insert-boundaries.svg' | relative_url }}" alt="INSERT 하나가 두 샤드와 세 파티션으로 나뉜다. 샤드와 파티션을 모두 한꺼번에 되돌리는 경계는 없다." width="480" height="277" loading="eager" decoding="async">
  <figcaption>그림 1. 샤드 두 개를 가정한 예시. 파티션 안에서도 입력이 단일 블록인지 별도로 확인한다.</figcaption>
</figure>


| 적재 경로 | 어디까지 함께 성공하거나 실패하나? |
| --- | --- |
| 한 MergeTree 테이블, 한 파티션, 한 블록 | 공식 문서의 기본 사례다. 조건을 만족하면 그 블록은 일부 행만 반영되지 않는다. `BEGIN`은 필요 없다. |
| 한 테이블의 여러 파티션 | 파티션별로 위의 조건을 판단한다. 여러 파티션을 한꺼번에 되돌리는 약속은 없다. |
| `Distributed` 테이블 | 전체 클러스터에 대한 원자성이 없다. 샤드별로 그 안의 테이블과 파티션 조건을 다시 본다. |
| `Buffer` 테이블 | 같은 ACID 보장을 가정하지 않는다. |
| 비동기 INSERT | 기본 사례의 조건에서 `wait_for_async_insert = 1`이면 플러시 결과를 기다린다. `0`의 조기 성공 응답을 테이블 반영으로 해석하면 안 된다. |

클라이언트가 말하는 ‘배치 한 건’이 ClickHouse가 처리하는 ‘블록 한 개’라는 보장도 없다. 입력 포맷과 블록 크기 설정에 따라 나뉠 수 있다. 그리고 **원자성**, **몇 복제본에 기록을 기다릴지**, **저장 매체에 동기화할지**는 별개의 질문이다.

후자의 두 가지를 검토할 때는 각각 `insert_quorum`과 `fsync_after_insert`의 적용 조건을 본다. [ClickHouse 공식 문서: INSERT의 ACID 보장](https://clickhouse.com/docs/concepts/features/operations/insert/transactions)

## BEGIN은 무엇을 다르게 하나?

같은 연결에서 `INSERT A`가 성공한 뒤 `INSERT B`가 실패하면, 일반적인 두 INSERT에서 A가 자동으로 취소되지는 않는다. 명시적 트랜잭션은 지원되는 명령을 **같은 세션의** `BEGIN TRANSACTION`과 `COMMIT` 또는 `ROLLBACK` 사이로 묶는다.

[25.8 LTS 소스의 트랜잭션 인터프리터](https://github.com/ClickHouse/ClickHouse/blob/v25.8.1.5101-lts/src/Interpreters/InterpreterTransactionControlQuery.cpp)를 보면 BEGIN이 트랜잭션을 세션에 붙이고, COMMIT은 해당 세션에서 그 트랜잭션을 꺼낸다.

공식 문서 기준으로 이 기능은 **실험적**이다. Atomic 데이터베이스, 비복제 MergeTree, Keeper 또는 ZooKeeper, 서버 설정 `allow_experimental_transactions`가 필요하다. Keeper가 있다고 해서 `ReplicatedMergeTree`나 `Distributed` 쓰기까지 같은 경계에 들어오는 것은 아니다.

### 실습: 롤백할 수 있다는 것과 조회에서 숨겨진다는 것은 다르다

아래는 20장 학습 문서의 **25.8.33.6 단일 서버와 Keeper 격리 실습**을 재현하기 위한 예다. 실습 전용 테이블을 트랜잭션 밖에서 만들고, 비동기 INSERT를 끈다.

```sql
-- 준비: 같은 Atomic DB에서 실행
CREATE TABLE tx_demo (id UInt64) ENGINE = MergeTree ORDER BY id;

-- 세션 B에서 먼저 실행하고 트랜잭션을 열어 둔다.
BEGIN TRANSACTION;

-- 세션 A에서 실행하고 아직 커밋하지 않는다.
SET async_insert = 0;
BEGIN TRANSACTION;
INSERT INTO tx_demo VALUES (101);

-- A, B, 그리고 트랜잭션을 열지 않은 C에서 각각 실행한다.
SELECT count() FROM tx_demo WHERE id = 101;

-- 관측을 마친 뒤 A와 B에서 각각 실행한다.
ROLLBACK;
```

| 관측 시점 | A: 쓰기 세션 | B: 먼저 열린 스냅샷 | C: 트랜잭션 밖 일반 조회 |
| --- | ---: | ---: | ---: |
| A의 INSERT 후, 롤백 전 | 1 | 0 | 1 |
| A의 롤백과 B 종료 후 | 0 | 0 | 관측하지 않음 |

이 환경에서는 C가 커밋 전 행을 봤다. **롤백이 동작했다는 사실만으로 모든 조회가 미커밋 데이터를 보지 않는다고 결론 내릴 수 없다.** 이 표는 해당 버전과 구성의 관측 기록이며 분산 클러스터에서의 실측은 아니다.

## 운영에서 배치 응답이 끊기면

예를 들어 날짜별 데이터가 서로 다른 파티션에 적재되는 상황에서 응답이 유실됐다면, 자동으로 실패 처리하고 같은 배치를 통째로 다시 보내지 않는다. 이미 들어간 데이터와 아직 없는 데이터가 섞여 있을 수 있다.

1. **원본 배치와 저장 결과를 대조한다.** 배치 ID와 소스 오프셋을 기준으로, 해당 파티션·샤드에 기대한 이벤트가 실제로 들어갔는지 본다. 비동기 경로라면 아직 큐에 남아 있는지도 살핀다.
2. **재시도 멱등성을 미리 설계한다.** 이벤트 ID나 적재 경로에 맞는 deduplication 설정을 사용하고, 동일한 요청을 다시 보냈을 때 중복이 없는지 테스트한다. 로그에 배치 ID를 남기는 것과 실제 중복 방지는 별개다. [ClickHouse INSERT 재시도 중복 제거 문서](https://clickhouse.com/docs/guides/developer/deduplicating-inserts-on-retries)
3. **업무 원자성이 필요하면 원장에서 책임진다.** 두 주문 변경이 반드시 함께 성공해야 한다면 원장 DB에서 트랜잭션으로 묶고, ClickHouse는 커밋된 변경을 받아 분석한다.

### «10만 건 요청»을 재시도할 때 전체 건수만 보면 안 되는 이유

예를 들어 첫 시도에서 A 파티션은 성공하고 B 파티션은 누락됐다고 하자. 재시도에서 A가 중복되고 B가 여전히 누락되면, 두 파티션의 기대 건수가 같을 때 전체 행 수만 우연히 맞을 수 있다. 배치별 합계를 첫 점검으로 쓰더라도 **파티션·소스 이벤트 ID별로 누락과 중복을 따로** 확인해야 한다.

블록 기반 deduplication을 쓴다면, 동일한 INSERT와 같은 블록 구성이 재시도에서 유지되는지, 중복 제거 이력이 보관되는 범위 안에서 재시도하는지 확인한다. 그 범위를 벗어난 장기 재처리에는 별도의 멱등 전략이 필요하다.

[INSERT 재시도 중복 제거 문서](https://clickhouse.com/docs/concepts/features/operations/insert/deduplicating-inserts-on-retries)

## 복습과 다음 실험

- 한 INSERT가 두 샤드와 여러 파티션에 걸친다면, 응답을 못 받았을 때 무엇을 기준으로 저장 결과를 대조할까?
- 실습에서 B는 새 행을 못 봤는데 C는 왜 볼 수 있었을까? 이 결과는 롤백 성공 여부와 어떻게 다른가?
- **다음 실험:** 격리 환경에서 같은 배치의 두 파티션 중 한쪽만 반영된 상태를 만들고, 같은 배치 ID로 재처리한 뒤 소스 이벤트별 누락과 중복을 검사한다. 전체 건수만 맞는 경우와 이벤트 단위로 맞는 경우를 구분한다.

관련 글: [ClickHouse Lightweight UPDATE: 한 행을 바꾸면 디스크에는 무엇이 쓰일까?]({{ '/notes/clickhouse-lightweight-update/' | relative_url }})
