---
title: "ClickHouse Lightweight UPDATE: 한 행을 바꾸면 디스크에는 무엇이 쓰일까?"
description: "Patch part가 원본을 다시 쓰지 않고 변경값을 보여주는 원리와, 그 비용이 읽기와 병합으로 어떻게 옮겨가는지 정리합니다."
tags: [ClickHouse, MergeTree, 데이터 엔지니어링]
---

ClickHouse에서 한 행의 상태를 바꾸면 원본 데이터 파일도 바로 바뀔까? **Lightweight `UPDATE`는 원본 part를 즉시 다시 쓰는 대신, 바뀐 값과 행의 위치를 작은 patch part에 기록한다.** 이후 조회는 patch를 적용해 새 값을 보여주고, 백그라운드 병합 등이 변경을 데이터 part에 반영한다. 쓰기가 가벼워진 대신, 그 사이에 읽기가 할 일이 늘어난다.

이 글의 구현 설명은 ClickHouse 25.8 LTS 소스와 공식 문서에 나오는 patch 형식을 기준으로 한다. [공식 SQL 문서](https://clickhouse.com/docs/reference/statements/update)는 이 기능을 베타로 안내한다. 적용할 서버 버전의 지원 엔진과 설정을 먼저 확인해야 한다.

## 상태 하나를 바꾸는 예

아래는 빈 테스트 환경에서 동작을 살펴보기 위한 예제다. 벤치마크 결과는 아니다.

```sql
CREATE TABLE update_demo (
    id UInt64,
    status String
)
ENGINE = MergeTree
ORDER BY id
SETTINGS enable_block_number_column = 1,
         enable_block_offset_column = 1;

INSERT INTO update_demo VALUES (1, 'queued'), (2, 'queued');

SET enable_lightweight_update = 1;
UPDATE update_demo SET status = 'done' WHERE id = 2;

SELECT id, status FROM update_demo ORDER BY id;
-- 기대 결과: (1, 'queued'), (2, 'done')
```

`id = 2`를 만족하는 행을 찾는 일은 여전히 필요하다. 위 예에서는 `id`가 정렬 키라 탐색 범위를 줄이기 좋지만, 프루닝이 안 되는 조건이면 수정하는 행이 적어도 많이 읽을 수 있다. 또한 기본 키나 파티션 키 계산에 쓰이는 컬럼은 이 방식으로 바꿀 수 없다.

## UPDATE부터 조회, 병합까지

1. **쓰기:** 현재 보이는 데이터 part 스냅샷에서 조건에 맞는 행을 찾는다. 변경한 컬럼의 값에 행 위치와 버전 정보를 붙여 patch part를 쓴다. 명령은 patch 생성이 끝난 뒤 반환한다. 25.8의 [`InterpreterUpdateQuery::execute` 소스](https://github.com/ClickHouse/ClickHouse/blob/v25.8.1.5101-lts/src/Interpreters/InterpreterUpdateQuery.cpp#L62-L99)를 보면, 설정과 엔진 지원 여부를 검사하고 테이블의 `updateLightweight` 경로로 넘긴다.
2. **읽기:** 그 patch가 보이는 이후의 일반 `SELECT`는 원본 행에 새 값을 덮어 보여준다. 물리적인 병합을 기다리거나 `FINAL`을 붙일 필요가 없다. 이 설명이 다른 복제본에서도 즉시 보인다는 보장이나 여러 문장을 묶는 트랜잭션을 뜻하지는 않는다.
3. **병합과 정리:** 이후 병합이나 mutation이 변경값을 새 데이터 part에 반영한다. 적용 대상인 활성 part에 변경이 모두 반영되면, 더 이상 필요 없는 patch가 정리된다.

### 병합 도중 원본 part가 바뀌면?

예를 들어 UPDATE가 part B와 C를 읽는 동안 별도 병합이 B와 C를 A로 만들었다고 하자. A에서는 원래 part 이름과 행의 위치가 달라져 예전 주소를 그대로 쓸 수 없다.

| 조회할 때의 상황 | patch를 맞추는 기준 |
| --- | --- |
| 원본 part가 그대로 있다 | `_part`와 `_part_offset`으로 정렬된 위치를 맞춘다. |
| 원본 part가 병합되어 다른 part로 바뀌었다 | 원래 INSERT 블록과 그 안의 행을 가리키는 `_block_number`, `_block_offset`으로 조인한다. 이 경로는 더 많은 메모리를 쓸 수 있다. |

같은 원본 파티션이라도 수정 컬럼의 조합이 다르면 patch 파티션이 달라진다. 예를 들어 `SET status = …`와 `SET status = …, retry_count = …`는 서로 다른 patch 파티션을 만든다. 같은 patch 파티션 안에서 변경이 겹치면 patch 병합이 `_data_version`을 기준으로 최신 변경을 남긴다. [ClickHouse 구현 설명](https://clickhouse.com/blog/updates-in-clickhouse-2-sql-style-updates)

## 어떤 UPDATE를 선택할까?

| 방식 | 어울리는 상황 | 살펴볼 비용 |
| --- | --- | --- |
| Lightweight `UPDATE` | 분석 테이블에서 소수의 행과 컬럼을 정정 | patch 생성량, 조회 시 patch 적용 비용 |
| `ALTER TABLE … UPDATE` | 영향 범위가 넓은 일괄 변경 | 대상 part의 영향받는 컬럼 재작성, mutation 완료 시간 |
| `ReplacingMergeTree`에 새 버전 INSERT | CDC처럼 새 행 버전을 계속 받는 경우 | 병합 전 중복을 조회에서 어떻게 처리할지; 필요에 따라 `FINAL` 등 |

공식 문서의 **약 10%**는 선택을 돕는 경험적 기준이지, 기능 한도나 성능 보장이 아니다. 바꾸는 행이 적더라도 자주 쪼개서 수정하면 patch가 쌓인다. 공식 문서 기준으로 patch가 적용될 컬럼의 skip index는 해당 part에서 사용하지 않고, 테이블에 patch가 남아 있으면 projection도 사용하지 않는다. 핵심 쿼리가 이 최적화에 기대고 있다면 **UPDATE 응답 시간뿐 아니라 patch가 쌓인 동안의 SELECT p95**도 비교해야 한다. [공식 성능 유의사항](https://clickhouse.com/docs/reference/statements/update#performance-considerations)

## 복습과 다음 실험

- UPDATE가 끝난 직후 SELECT에 새 값이 보이는 것과, 원본을 대신할 part에 새 값이 물리적으로 반영되는 것은 어떻게 다를까?
- part 이름과 오프셋으로 맞추지 못할 때 블록 번호와 블록 오프셋이 필요한 이유는 뭘까?
- **다음 실험:** 같은 행 1,000개를 한 번의 `WHERE id IN (…)`으로 정정할 때와 1,000번의 작은 UPDATE로 나눌 때를 테스트 환경에서 비교한다. UPDATE 시간, `system.parts`의 활성 patch 수와 바이트, 병합 전후 SELECT p95를 함께 기록한다. 이 글에서는 직접 측정하지 않았다.

관련 글: [카카오의 ClickHouse 운영 사례: 작은 part와 Keeper 지연]({{ '/notes/kakao-clickhouse-at-scale/' | relative_url }})
