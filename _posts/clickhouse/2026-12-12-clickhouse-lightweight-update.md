---
title: "ClickHouse Lightweight UPDATE: 한 행을 바꾸면 디스크에는 무엇이 쓰일까?"
description: "Patch part가 원본을 다시 쓰지 않고 변경값을 보여주는 원리와, 그 비용이 읽기와 병합으로 어떻게 옮겨가는지 정리합니다."
tags: [ClickHouse, MergeTree, 데이터 엔지니어링]
track: clickhouse
study_order: 20
level: "중급"
study_minutes: 12
short_title: "Lightweight UPDATE와 Patch Part"
quick_example: "id=2의 나이가 25에서 26으로 바뀌었다. 원본 파일을 즉시 고치는 대신 변경값을 별도 기록하고, SELECT에서는 원본과 변경값을 합쳐 26을 보여준다."
takeaways:
  - "변경값과 행 위치를 Patch Part에 기록하므로 원본을 즉시 다시 쓰지 않는다."
  - "일반 SELECT는 패치를 반영한다. 이후 병합이 변경을 데이터 Part에 기록한다."
  - "작은 정정은 유리할 수 있지만 패치가 누적된 동안의 읽기 비용과 집계 정합성도 검증해야 한다."
reading_route: "3행 예제 → 쓰기·읽기·병합 그림 → 변경이 겹칠 때의 구현 → 적용 판단"
glossary:
  - term: "Part"
    definition: "MergeTree가 저장하는 불변 데이터 묶음. 병합을 통해 새 묶음으로 대체된다."
  - term: "Patch Part"
    definition: "수정된 값과 적용할 행의 위치·버전 정보를 담는 별도 데이터 묶음."
  - term: "Merge / Mutation"
    definition: "데이터 묶음의 백그라운드 병합 / 기존 데이터 변경을 반영하는 처리."
---

ClickHouse에서 한 행의 상태를 바꾸면 원본 데이터 파일도 바로 바뀔까? **Lightweight `UPDATE`는 원본 part를 즉시 다시 쓰는 대신, 바뀐 값과 행의 위치를 작은 patch part에 기록한다.** 이후 조회는 patch를 적용해 새 값을 보여주고, 백그라운드 병합 등이 변경을 데이터 part에 반영한다. 쓰기가 가벼워진 대신, 그 사이에 읽기가 할 일이 늘어난다.

이 글의 구현 설명은 ClickHouse 25.8 LTS 소스와 공식 문서에 나오는 patch 형식을 기준으로 한다. [공식 SQL 문서](https://clickhouse.com/docs/reference/statements/update)는 이 기능을 베타로 안내한다. 적용할 서버 버전의 지원 엔진과 설정을 먼저 확인해야 한다.

## 상태 하나를 바꾸는 예

기존 학습 기록의 **ClickHouse 25.8.33.6 격리 실습**을 재현하는 예다. 예제는 식별자와 나이만 남겼다. 병합을 멈춘 동안 일반 `SELECT`는 ID 2의 새 값인 **26**을 반환했고, `system.parts`에는 **3행짜리 원본 part와 1행짜리 patch part**가 함께 있었다.

이 실습에서 확인한 건 **병합 전에 새 값이 보인다**는 점이다. Hash Join 경로의 재현이나 성능 측정은 아니다.

**입력과 기대 결과를 먼저 확인한다.**

| ID | UPDATE 전 age | UPDATE 후 SELECT의 age |
|---:|---:|---:|
| 1 | 30 | 30 |
| 2 | 25 | **26** |
| 3 | 28 | 28 |

원본의 age=25가 물리적으로 바뀌는 시점과 SELECT에서 26을 보는 시점은 다르다. 아래 SQL은 이 차이를 확인하는 실습이다.

```sql
-- 운영 테이블이 아닌 격리된 테스트 DB에서만 실행한다.
CREATE TABLE update_demo (
    id UInt64,
    age UInt8
)
ENGINE = MergeTree
ORDER BY id
SETTINGS enable_block_number_column = 1,
         enable_block_offset_column = 1;

SET enable_lightweight_update = 1;
SYSTEM STOP MERGES update_demo;

INSERT INTO update_demo VALUES (1, 30), (2, 25), (3, 28);
UPDATE update_demo SET age = 26 WHERE id = 2;

SELECT id, age FROM update_demo WHERE id = 2;
SELECT partition_id, name, rows
FROM system.parts
WHERE database = currentDatabase()
  AND table = 'update_demo' AND active
ORDER BY partition_id, name;

SYSTEM START MERGES update_demo;
```

`id = 2`를 만족하는 행을 찾는 일은 여전히 필요하다. 위 예에서는 `id`가 정렬 키라 탐색 범위를 줄이기 좋지만, 프루닝이 안 되는 조건이면 수정하는 행이 적어도 많이 읽을 수 있다. `ORDER BY`가 유일성을 보장하지는 않으므로 같은 ID가 여러 행에 있으면 조건에 맞는 행이 모두 수정된다. 기본 키나 파티션 키 계산에 쓰이는 컬럼은 이 방식으로 바꿀 수 없다.

## UPDATE부터 조회, 병합까지

<figure class="note-figure">
  <img src="{{ '/assets/diagrams/clickhouse-update-lifecycle.svg' | relative_url }}" alt="UPDATE는 바뀐 값만 패치에 기록한다. SELECT는 원본에 패치를 적용하고, 이후 병합이 변경값을 데이터 part에 기록한다." width="480" height="297" loading="eager" decoding="async">
  <figcaption>그림 1. 25에서 26으로 바뀐 예시. 조회에서 바뀐 값이 보이는 시점과 데이터 part가 다시 쓰이는 시점은 다르다.</figcaption>
</figure>


1. **쓰기:** 현재 보이는 데이터 part 스냅샷에서 조건에 맞는 행을 찾는다. 변경한 컬럼의 값에 행 위치와 버전 정보를 붙여 patch part를 쓴다. 명령은 patch 생성이 끝난 뒤 반환한다. 25.8의 [`InterpreterUpdateQuery::execute` 소스](https://github.com/ClickHouse/ClickHouse/blob/v25.8.1.5101-lts/src/Interpreters/InterpreterUpdateQuery.cpp#L62-L99)를 보면, 설정과 엔진 지원 여부를 검사하고 테이블의 `updateLightweight` 경로로 넘긴다.
2. **읽기:** 그 patch가 보이는 이후의 일반 `SELECT`는 원본 행에 새 값을 덮어 보여준다. 물리적인 병합을 기다리거나 `FINAL`을 붙일 필요가 없다. 이 설명이 다른 복제본에서도 즉시 보인다는 보장이나 여러 문장을 묶는 트랜잭션을 뜻하지는 않는다.
3. **병합과 정리:** 이후 병합이나 mutation이 변경값을 새 데이터 part에 반영한다. 적용 대상인 활성 part에 변경이 모두 반영되면, 더 이상 필요 없는 patch가 정리된다.

### 병합 도중 원본 part가 바뀌면?

예를 들어 UPDATE가 part B와 C를 읽는 동안 별도 병합이 B와 C를 A로 만들었다고 하자. A에서는 원래 part 이름과 행의 위치가 달라져 예전 주소를 그대로 쓸 수 없다.

| 조회할 때의 상황 | patch를 맞추는 기준 |
| --- | --- |
| 원본 part가 그대로 있다 | `_part`와 `_part_offset`으로 정렬된 위치를 맞춘다. |
| 원본 part가 병합되어 다른 part로 바뀌었다 | 원래 INSERT 블록과 그 안의 행을 가리키는 `_block_number`, `_block_offset`으로 조인한다. 이 경로는 더 많은 메모리를 쓸 수 있다. |

같은 원본 파티션이라도 수정 컬럼의 조합이 다르면 patch 파티션이 달라진다. 예를 들어 `SET status = …`와 `SET status = …, retry_count = …`는 서로 다른 patch 파티션을 만든다.

같은 patch 파티션 안에서 변경이 겹치면 patch 병합이 `_data_version`을 기준으로 최신 변경을 남긴다. [ClickHouse 구현 설명](https://clickhouse.com/blog/updates-in-clickhouse-2-sql-style-updates)

## 어떤 UPDATE를 선택할까?

| 방식 | 어울리는 상황 | 살펴볼 비용 |
| --- | --- | --- |
| Lightweight `UPDATE` | 분석 테이블에서 소수의 행과 컬럼을 정정 | patch 생성량, 조회 시 patch 적용 비용 |
| `ALTER TABLE … UPDATE` | 영향 범위가 넓은 일괄 변경 | 대상 part의 영향받는 컬럼 재작성, mutation 완료 시간 |
| `ReplacingMergeTree`에 새 버전 INSERT | CDC처럼 새 행 버전을 계속 받는 경우 | 병합 전 중복을 조회에서 어떻게 처리할지; 필요에 따라 `FINAL` 등 |

공식 문서의 **약 10%**는 선택을 돕는 경험적 기준이지, 기능 한도나 성능 보장이 아니다. 바꾸는 행이 적더라도 자주 쪼개서 수정하면 patch가 쌓인다. 공식 문서 기준으로 patch가 적용될 컬럼의 skip index는 해당 part에서 사용하지 않고, 테이블에 patch가 남아 있으면 projection도 사용하지 않는다.

핵심 쿼리가 이 최적화에 기대고 있다면 **UPDATE 응답 시간뿐 아니라 patch가 쌓인 동안의 SELECT p95**도 비교해야 한다. [공식 성능 유의사항](https://clickhouse.com/docs/reference/statements/update#performance-considerations)

## 운영에서는 어디에 쓸까?

**ClickHouse가 관리하는 컬럼의 소량 보정부터** 시작한다. 예를 들어 대시보드 집계에 쓰이지 않는 분석용 분류 라벨은 첫 적용 대상으로 적합하다. 반면 주문 금액이나 상태처럼 원장에 있는 값은 원장에서 고친 뒤 CDC로 전달한다. ClickHouse 복제본만 따로 고치면 이후 원장과 값이 달라지거나 새 CDC 버전에 보정값이 덮일 수 있다.

**이미 만들어진 집계는 별개다.** 증분 Materialized View는 새로 INSERT된 블록을 처리한다. 과거 주문 금액을 Lightweight UPDATE로 고쳐도, 대상 집계 테이블에서 기존 금액이 자동으로 빠지고 새 금액이 더해지지는 않는다.

정정이 집계에도 필요하다면 영향을 받은 날짜나 파티션을 확정하고, 그 구간을 재집계해 교체한 뒤 원장 합계와 대조한다. 기존 집계에 새 합계를 그대로 더해 이중 집계하지 않도록 주의한다. [ClickHouse 증분 MV 문서](https://clickhouse.com/docs/materialized-view/incremental-materialized-view)

운영에서 첫 배치를 검증할 때는 세 가지를 본다.

1. **대상:** 서버 버전·테이블 엔진·설정을 확인하고, 업데이트 전 같은 `WHERE`로 대상 행 수와 값을 대조한다. 같은 값으로 정정할 ID는 작은 배치로 묶는다.
2. **가시성과 정합성:** 실행 노드에서 새 값이 보이는 시점과 대시보드가 실제로 읽는 분산·복제 경로에서 보이는 시점을 확인한다. 원장 변경이라면 원장 커밋, ClickHouse 반영, 대시보드 관측 시점을 같은 이벤트 ID로 기록하면 어디서 늦는지 구분할 수 있다. 한 번의 `UPDATE`가 반환됐다고 해서 여러 샤드나 후속 집계까지 함께 반영되는 트랜잭션이 생기는 건 아니다. [ClickHouse의 트랜잭션과 INSERT 보장](https://clickhouse.com/docs/concepts/features/operations/insert/transactions)
3. **비용:** 대표 SELECT의 p95와 읽은 행 수, 활성 patch part의 수와 바이트를 배치 전후로 비교한다. 패치가 쌓이는 동안 조회가 느려진다면, UPDATE 자체가 빨라도 배치 크기와 적용 방식을 다시 본다.

### 수정한 행이 적어도 느릴 수 있는 두 구간

**업데이트 대상 탐색**과 **패치가 남은 테이블 조회**를 따로 본다. 전자가 느리면 `WHERE`가 실제로 읽은 행·바이트와 대상이 여러 part로 흩어졌는지부터 확인한다. UPDATE가 빠른데 후자가 느리면 같은 조회를 패치가 없을 때, 패치가 쌓였을 때, 변경이 병합에 반영된 뒤에 나눠 측정한다.

캐시나 부하가 크게 다른 시간대의 p95를 그대로 비교하면 패치의 영향을 분리하기 어렵다. [공식 성능 유의사항](https://clickhouse.com/docs/reference/statements/update#performance-considerations)

## 복습과 다음 실험

- UPDATE가 끝난 직후 SELECT에 새 값이 보이는 것과, 원본을 대신할 part에 새 값이 물리적으로 반영되는 것은 어떻게 다를까?
- part 이름과 오프셋으로 맞추지 못할 때 블록 번호와 블록 오프셋이 필요한 이유는 뭘까?
- 원본 주문 금액을 정정했는데 증분 MV의 일별 합계가 그대로라면, 어느 구간을 어떤 데이터로 다시 계산할까?
- **다음 실험:** 같은 행 1,000개를 한 번의 `WHERE id IN (…)`으로 정정할 때와 1,000번의 작은 UPDATE로 나눌 때를 테스트 환경에서 비교한다. UPDATE 시간, `system.parts`의 활성 patch 수와 바이트, 병합 전후 SELECT p95를 함께 기록한다. 이 성능 비교는 위의 격리 실습과 별개이며 아직 측정하지 않았다.

관련 글: [카카오의 ClickHouse 운영 사례: 작은 part와 Keeper 지연]({{ '/notes/kakao-clickhouse-at-scale/' | relative_url }})
