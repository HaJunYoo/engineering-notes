---
title: "Chronon Deep Dive: 선언적 피처 정의부터 Point-in-Time 학습과 실시간 서빙까지"
description: "Chronon 0.0.117 공개 소스로 Source, GroupBy, Join, 컴파일러, Spark backfill, 온라인 Fetcher, IR과 Sawtooth Window, CDC, 정합성과 도입 기준을 분석한다."
tags: [Feature Store, Chronon, Spark, Flink, 데이터 엔지니어링, 추천 시스템, FDS]
track: feature-store
study_order: 20
level: "심화"
study_minutes: 35
short_title: "Chronon: 하나의 정의로 학습과 서빙"
quick_example: "최근 7일 클릭 수를 학습용 Spark 작업과 실시간 스트림에서 각각 구현하면 시간 경계나 중복 제거 정책이 달라질 수 있다. 하나의 피처 정의를 공유하고 경로별 결과를 검증하는 문제다."
takeaways:
  - "GroupBy와 Join으로 계산 정의와 피처 사용 계약을 분리한다."
  - "오프라인 학습 경로는 과거의 예측 시점을 재현하고 온라인 경로는 배치와 스트림 상태를 결합한다."
  - "Sawtooth Window와 Fetcher의 내부 동작, 실제 조회 가용성은 심화에서 검증한다."
reading_route: "첫 학습: 1–2절(정의), 4–5절(학습·서빙), 7절(조회). 다음 학습: 3·6·8–12절(컴파일러·윈도우·정합성·설계). 마지막 13절 복습. 전체를 한 번에 읽을 필요는 없다."
glossary:
  - term: "GroupBy"
    definition: "원천 데이터에서 엔티티별로 집계할 피처를 정의하는 단위."
  - term: "Join"
    definition: "학습 행 또는 온라인 요청과 여러 피처를 연결하는 정의."
  - term: "Point-in-Time(PIT)"
    definition: "예측 기준 시각에 사용할 수 있는 정보만 사용하는 시간 조건."
  - term: "Control Plane / Data Plane"
    definition: "정의·배포·스케줄을 관리하는 경로 / 실제 계산·저장·조회를 수행하는 경로."
---

## 1. Chronon은 Feature Store인가, Feature Computation Framework인가?

**Chronon의 핵심은 피처를 보관하는 저장소가 아니라, 하나의 선언적 피처 정의로 과거 학습 데이터와 현재 서빙 데이터를 만들어 내는 실행 체계다.** Airbnb가 만든 오픈소스 플랫폼으로, 데이터 엔지니어링의 어려운 부분인 시간 기준 집계와 배치·스트림 계산, 학습용 조인, 온라인 조회를 연결한다.

보통 Feature Store를 설명할 때 Registry, Offline Store, Online Store, Serving API를 그린다. 하지만 다음 질문을 해결하지 못하면 저장소만 있어도 실제 작업량은 줄지 않는다.

- 최근 7일 클릭 수를 새 피처로 정의할 때 Spark ETL과 스트리밍 작업을 각각 작성해야 하는가?
- 지금 정의한 피처를 지난해의 예측 시점으로 돌아가 계산할 수 있는가?
- 배치로 계산한 30일 집계와 오늘의 이벤트를 결합할 때 경계에서 중복 없이 처리할 수 있는가?
- 학습 당시 만들어진 피처와 운영에서 실제 사용된 값의 차이를 어떻게 발견할까?

이 글은 [Airbnb의 초기 설계 글](https://airbnb.tech/data/chronon-a-declarative-feature-engineering-framework/)과 [오픈소스 공개 글](https://airbnb.tech/data/chronon-airbnbs-ml-feature-platform-is-now-open-source/), 공식 문서 및 **0.0.117 릴리스 커밋 [63cfdf2](https://github.com/airbnb/chronon/commit/63cfdf26c91022763504805eacf8dee910a25d61)**의 코드를 기준으로 분석한다.

릴리스 날짜는 2026-12-12, 조사일은 2026-12-31이다. 공개 구현과 운영 기업의 자체 통합은 구분한다. 전체 클러스터 성능을 독립적으로 벤치마크한 글은 아니다.

<figure class="note-figure">
  <img src="{{ '/assets/diagrams/chronon-control-data-plane.svg' | relative_url }}" alt="Git 피처 정의와 컴파일러, Airflow control plane, Spark와 스트리밍 계산, 오프라인 학습 테이블, 온라인 KV, Fetcher 및 응답 로그 비교를 연결한 아키텍처." width="480" height="620" loading="eager" decoding="async">
  <figcaption>그림 1. Chronon의 공개 구조를 바탕으로 재구성한 개념도. 배치 엔진은 학습 테이블 생성뿐 아니라 온라인 KV를 초기화하는 역할도 수행한다. 정의·메타데이터의 제어 흐름과 데이터 계산 흐름을 단순화했다.</figcaption>
</figure>

**한 번에 읽어야 할 내용은 아니다.** 처음에는 아래 네 단계를 하나의 흐름으로 생각하면 된다.

1. 피처 정의: 최근 7일 클릭 수라는 계산 규칙을 작성한다.
2. 학습: 과거의 예측 시점마다 그 규칙으로 값을 계산한다.
3. 온라인: 배치 상태와 신규 이벤트를 결합해 조회할 상태를 유지한다.
4. 요청: Fetcher가 필요한 값을 가져와 모델에 전달한다.

컴파일러, 타일 경계, 저장소 선택 및 정확성 검증은 이 구조를 이해한 뒤 읽어도 된다. 단, 실제 도입 판단에는 각 심화 절의 한계와 운영 조건까지 확인한다.

## 2. 피처를 표현하는 네 가지 기본 단위

Chronon은 SQL과 Python의 익숙한 개념을 사용하되, 단순 테이블 선언에는 없는 시간 의미를 함께 표현한다.

| 구성요소 | 의미 | 예시 | 실행 결과 |
|---|---|---|---|
| Source | 원천 및 시간·필드 추출 조건 | 주문 로그, 상품 스냅샷 | 계산에 사용할 데이터 |
| GroupBy | 키별 피처 계산 | 사용자별 최근 24시간 주문 수 | 재사용할 피처 그룹 |
| Join | 여러 피처 그룹을 예측 시점에 맞춰 결합 | 추천 랭킹 입력 벡터 | 학습 데이터셋 또는 온라인 응답 |
| StagingQuery | 복잡한 배치 SQL 전처리 | 여러 원천의 정규화 | 중간 테이블 |

Source는 DB 커넥터만을 의미하지 않는다. GroupBy가 무엇을 어떤 시각 기준으로 계산할지 알려주는 논리적 원천이다. Join은 물리적 테이블 하나를 가리키는 대신 여러 GroupBy의 결과를 결합하는 소비 계약에 가깝다.

### 2.1 EventSource와 EntitySource

이벤트와 엔터티는 시간에 따른 변화 방식이 다르다. 후자는 전후 상태가 바뀔 수 있지만 전자는 발생한 사실을 추가하는 형태로 모델링한다.

| 원천 | Offline | Online 갱신 | 예 |
|---|---|---|---|
| Batch EventSource | 날짜 파티션 이벤트 테이블 | 배치 적재 | 일 단위 활동 집계 |
| Streaming EventSource | 같은 이벤트의 역사 테이블 | 이벤트 topic | 실시간 클릭 수 |
| Batch EntitySource | 주기적 전체 스냅샷 | 배치 적재 | 상품 카테고리 |
| Streaming EntitySource | 스냅샷과 변경 이력 테이블 | 변경 topic | 가변 엔터티 정보 |
| ExternalSource | 별도의 이력 또는 부트스트랩이 필요할 수 있음 | 등록한 handler / 요청 값 | 외부 서비스 응답 |

공식 [Source 문서](https://chronon.ai/authoring_features/Source.html)와 [Online Integration](https://docs.chronon.ai/setup/Online_Integration.html)에 있는 구분이다.

예를 들어 정정이나 삭제가 가능한 원천을 불변 EventSource처럼 취급하면 단순 count나 sum은 계속 증가할 수 있다. 이를 해결하려면 변경 전후 값이 반영되는 CDC 계약이 필요하다. 단순히 Kafka를 연결했다는 사실만으로 정합성이 확보되는 것은 아니다.

### 2.2 GroupBy: 집계 단위를 모델과 분리하기

아래는 공개 Python API 형태를 이용해 구성한 합성 예시다. 별도 커넥터와 테이블을 준비해야 하는 정의 예제로, 실제 Chronon 클러스터 실행 결과는 아니다. 각 정의는 일반적인 feature repo에서 별도 파일로 관리한다.

```python
# group_bys/demo/activity.py
from ai.chronon.api.ttypes import Source, EventSource
from ai.chronon.query import Query, select
from ai.chronon.group_by import (
    GroupBy, Aggregation, Operation, Window, TimeUnit, Accuracy
)

events = Source(events=EventSource(
    table="demo.activity_history",
    topic="demo_activity_events",
    query=Query(
        selects=select("user_id", "amount"),
        time_column="ts"
    )
))

v1 = GroupBy(
    sources=[events],
    keys=["user_id"],
    online=True,
    accuracy=Accuracy.TEMPORAL,
    aggregations=[
        Aggregation(
            input_column="amount",
            operation=Operation.COUNT,
            windows=[Window(length=1, timeUnit=TimeUnit.HOURS)]
        ),
        Aggregation(
            input_column="amount",
            operation=Operation.SUM,
            windows=[Window(length=7, timeUnit=TimeUnit.DAYS)]
        )
    ]
)
```

같은 코드에서 사용자별 1시간 활동 수와 7일 금액 합계의 의미를 정의한다. `COUNT(amount)`는 null 처리 때문에 이벤트 자체의 개수와 다를 수 있으므로 실제 명세에서는 non-null 입력 조건을 테스트해야 한다.

집계가 필요하지 않은 데이터도 GroupBy로 표현할 수 있다. 예컨대 상품 스냅샷의 PK가 product_id이고 category, price가 피처라면 `aggregations=None`인 GroupBy를 사용한다.

### 2.3 Join: 학습 행과 온라인 요청의 공통 계약

```python
# joins/demo/ranking.py
from ai.chronon.api.ttypes import Source, EventSource
from ai.chronon.query import Query, select
from ai.chronon.join import Join, JoinPart
from group_bys.demo.activity import v1 as activity_v1

observations = Source(events=EventSource(
    table="demo.ranking_observations",
    query=Query(
        selects=select("user_id", "item_id", "request_id"),
        time_column="ts"
    )
))

v1 = Join(
    left=observations,
    right_parts=[
        JoinPart(group_by=activity_v1, prefix="user")
    ],
    online=True,
    check_consistency=True,
    sample_percent=5.0,
    row_ids=["request_id"]
)
```

학습 시 left의 각 관측 행에는 엔터티 키와 예측 시각이 있다. 온라인에서는 호출자가 키를 제공하므로 관측 테이블을 매 요청에 읽지 않는다. 여러 모델이 같은 GroupBy를 공유할 수 있으며, JoinPart의 key mapping과 prefix로 같은 GroupBy를 다른 역할의 엔터티에 재사용할 수 있다.

예를 들어 판매자와 구매자 모두의 활동 수가 필요할 때, 각각의 입력 키를 동일한 사용자 GroupBy에 매핑하고 응답 필드의 접두사를 구분한다. 별도 중복 ETL 두 개를 만드는 방식과 다르다. 단, 한 Join에 많은 그룹을 넣으면 요청 fan-out과 꼬리 지연이 증가한다.

코드 참고: [GroupBy 공개 예제](https://github.com/airbnb/chronon/blob/63cfdf26c91022763504805eacf8dee910a25d61/api/py/test/sample/group_bys/quickstart/returns.py), [Join API](https://chronon.ai/authoring_features/Join.html), [GroupBy API](https://docs.chronon.ai/authoring_features/GroupBy.html).

### 2.4 Python DSL은 임의 Python UDF를 실행한다는 뜻이 아니다

Python으로 명세를 생성하는 것, Python 코드를 Spark/Flink에서 계산하는 것은 다르다. Chronon의 기본 DSL은 선택·필터, 집계·윈도우 같은 실행 엔진이 해석할 수 있는 연산을 표현한다. 복잡한 배치 SQL을 다루는 StagingQuery는 있지만 [공식 문서](https://chronon.ai/authoring_features/StagingQuery.html)에서는 배치 갱신으로 설명한다.

임의의 Python 비즈니스 로직을 자동으로 동일하게 Spark, 스트림, JVM 서빙에서 실행한다고 가정해서는 안 된다.

확장 로직이 필요할 때는 다음을 구분한다.

- 명세 생성 시점의 Python 코드: 실행 계획을 작성하는 코드.
- 배치에서 실제 데이터에 실행되는 SQL/UDF: 엔진별 지원·버전 확인 필요.
- 온라인 요청값 기반 파생 피처: 지연과 실패 계약을 따로 정의.
- 모델 자체를 변환 연산으로 사용: ModelTransform과 해당 backend, 배포 조건 확인.

## 3. Control Plane: Git에 저장한 피처 정의는 어떻게 실행될까?

Chronon의 [compile.py](https://github.com/airbnb/chronon/blob/63cfdf26c91022763504805eacf8dee910a25d61/api/py/ai/chronon/repo/compile.py)는 Python 객체를 로드하고 검증하여 Thrift 기반 JSON으로 materialize한다.

여기서 materialize라는 말은 **명세 파일 생성**이다. 일반 Feature Store에서 오프라인 값을 KV로 복사한다는 의미의 materialization과 혼동하면 안 된다.

실행 흐름을 보면 다음과 같다.

1. 도메인 작성자가 feature repo에서 Source, GroupBy, Join을 수정한다.
2. compile 단계가 타입·의존성·메타데이터와 명세의 유효성을 검토하고 실행 가능한 구성 파일을 만든다.
3. 오케스트레이터가 구성 파일을 읽고 배치 적재, 스트림 계산, Join backfill 등 필요한 작업을 실행한다.
4. 모델이 조회할 구성과 키·값 스키마를 메타데이터로 온라인 저장소에 공개한다.
5. 실제 데이터와 메타데이터를 연결한 상태에서 조회되고, 로그와 비교 작업으로 품질을 확인한다.

공식 [Control Plane](https://docs.chronon.ai/setup/Overview.html), [Orchestration](https://docs.chronon.ai/setup/Orchestration.html), [Deploy](https://www.chronon.ai/test_deploy_serve/Deploy.html) 문서에는 Airflow 기반 통합이 설명돼 있다.

| 잡의 역할 | 실행 시점 | 확인할 결과 |
|---|---|---|
| GroupBy batch upload | 원천 파티션 도착 | KV 배치 상태/값과 serving info 갱신 |
| GroupBy streaming | 연속 실행 | 최신 이벤트 또는 타일 업데이트 |
| Join backfill / frontfill | 필요한 역사 범위 / 신규 파티션 | 데이터웨어하우스의 학습 행 |
| StagingQuery | 배치 스케줄 | 중간 SQL 결과 테이블 |
| Metadata upload | 구성 게시 | 조회 이름, 스키마, GroupBy 계약 |
| Consistency | 응답 로그 및 역사 데이터 준비 | 실측 온라인과 재계산 결과 차이 |

Git은 변경 이력의 SSOT로 유용하지만 Git commit만으로 운영 반영은 증명되지 않는다. 다음과 같은 상태를 추가로 관리하는 것이 좋다(자체 플랫폼 설계 제안).

`DEFINED → VALIDATED → ARTIFACT_READY → DATA_READY → SHADOW_VERIFIED → SERVING`

예를 들어 새로운 7일 window의 집계 스키마를 게시했지만 배치 초기 적재가 실패하면 아직 SERVING으로 전환해서는 안 된다. 이전 피처 계약과 저장 상태를 보존해 롤백이 가능하도록 한다.

## 4. Offline Data Plane: Point-in-Time Backfill

### 4.1 왜 최신 값으로 학습하면 안 되는가?

관측 시점 T에 예측한다고 가정한다. 사건이 발생한 뒤 만들어진 데이터를 예측 시점의 입력으로 사용하면 미래 정보가 유입된다(data leakage).

다음은 한 사용자의 합성 이벤트와 예측 요청이다. 시각 단위는 분으로 단순화했다.

| 이벤트 | 발생 t | 실제 온라인 가용 t | 값 |
|---|---:|---:|---:|
| a | 10 | 10 | 100 |
| b | 25 | 35 | 50 |
| c | 40 | 40 | 30 |

30분 window, t=30에서 발생시간만 고려한 과거 집계는 a와 b를 포함한 150이다. 하지만 b는 아직 도달하지 않았으므로 당시 온라인에서 접근 가능한 값은 100이다. t=45에서는 [15,45)라 a는 제외되고 b와 c의 합인 80이 된다. t=30인 예측을 나중에 t=45로 잘못 backfill하면 모델이 그때 볼 수 없던 값을 학습한다.

### 4.2 학습 행의 time column과 Accuracy

정확한 이벤트 시간 기준 집계라면 각 관측 행마다 논리적으로 `T - W <= event_time < T`인 데이터가 대상이다. 다만 Chronon의 실제 집계 연산과 온라인 압축 상태는 해상도 또는 근사 연산에 따른 한계가 있으므로 밀리초 정밀도 그 자체를 모든 결과의 절대 정확도라고 간주하지 않는다. 뒤의 Sawtooth 설명을 함께 봐야 한다.

| Accuracy | 일반적인 의미 | 학습과 서빙의 계약 |
|---|---|---|
| SNAPSHOT | 정해진 스냅샷 시점 기준 | 일 단위 배치 값 사용, 역사 데이터도 동일한 일 경계 |
| TEMPORAL | 예측 시점 기준의 시간 집계 | 이벤트 시각과 스트림 갱신을 이용한 시점 기준 피처 |

SNAPSHOT을 쓰더라도 실제 배치 게시가 자정에 완료되는 것은 아니다. TEMPORAL을 쓰더라도 late event와 장애로 인해 실제 조회 값이 재계산과 달라질 수 있다. Accuracy는 수학적·논리적 계산 방식을 선택하는 계약이지 물리적 신선도 보장이나 감사 로그를 대신하지 않는다.

### 4.3 Spark Join 소스 코드에서 확인

[Join.scala](https://github.com/airbnb/chronon/blob/63cfdf26c91022763504805eacf8dee910a25d61/spark/src/main/scala/ai/chronon/spark/Join.scala)의 `computeRange`에는 다음 과정이 드러난다.

- 관측 left DataFrame으로 시간·파티션 범위를 구한다.
- bootstrap 데이터로 이미 알 수 있는 피처를 먼저 보강한다.
- GroupBy별로 아직 계산이 필요한 관측 행을 결정한다.
- 필요한 키가 작으면 key filter, 일정 규모 이하이면 Bloom filter를 사용해 원천의 후보 행을 줄인다.
- GroupBy별 계산 결과를 최종 학습 행으로 결합한다.

Bloom filter는 실제 join의 정합성을 대체하지 않는다. 가능한 키만 미리 남기도록 대규모 원천의 처리량을 줄이기 위한 사전 필터이며 false positive가 가능하다. Chronon의 이 최적화는 키가 적은 backfill의 비용을 줄이는 데 특히 유리하지만 모든 키를 읽어야 하는 경우 같은 효율을 기대할 수 없다.

학습 데이터 생성은 운영 로그가 충분히 쌓일 때까지 기다리지 않고 새로운 피처를 실험할 수 있게 한다. 기존에 제공된 피처는 로그 또는 bootstrap으로 활용하고 새 피처만 재계산하는 접근도 고려할 수 있다.

## 5. Online Data Plane: 왜 배치와 스트림을 모두 필요로 할까?

30일 합계 피처가 있다고 가정하자. 실시간 시스템을 처음 띄울 때 지난 30일의 Kafka 이벤트를 전부 다시 읽는 방법은 비효율적이거나 retention 때문에 불가능할 수 있다. Chronon은 데이터웨어하우스의 역사 데이터를 가공해 배치 기준 상태를 온라인 저장소에 넣고, 이후의 변화는 스트리밍 입력을 통해 보강하는 구조를 가진다.

### 5.1 저장되는 것은 최종값만이 아니다

[api.thrift](https://github.com/airbnb/chronon/blob/63cfdf26c91022763504805eacf8dee910a25d61/api/thrift/api.thrift)의 `GroupByServingInfo`는 그룹 정의, 입력 및 선택된 필드의 Avro 스키마, key 스키마와 batchEndDate를 나타낸다. 주석에서 SNAPSHOT과 TEMPORAL의 온라인 상태 형태를 구분한다.

- SNAPSHOT: 배치 계산의 최종 출력값을 저장해 반환한다.
- TEMPORAL: 배치 중간 집계 상태와 배치 이후의 스트림 데이터를 조합한다.
- 타일링 옵션: 스트림 원시 행 대신 시간별 중간 집계 상태를 사용하는 경로가 있다.

가령 평균 금액은 최종 출력 52.17이 아니라 합계 1200과 개수 23을 기억해야 계속 정확하게 갱신할 수 있다. 평균이라는 하나의 최종 스칼라만 보관하면 다른 구간의 평균과 결합할 때 가중치가 없어진다.

### 5.2 IR(Intermediate Representation)과 공통 집계 엔진

[RowAggregator.scala](https://github.com/airbnb/chronon/blob/63cfdf26c91022763504805eacf8dee910a25d61/aggregator/src/main/scala/ai/chronon/aggregator/row/RowAggregator.scala)에는 상태 update, merge, finalize가 있다.

설계의 포인트는 서로 다른 실행 경로에서도 같은 집계 의미를 공유한다는 것이다.

| 연산 | 의미 | 평균 예 |
|---|---|---|
| update | 입력 행을 집계 상태에 반영 | sum에 x, count에 1 추가 |
| merge | 독립적으로 계산된 상태 결합 | 두 sum, 두 count를 각각 더함 |
| finalize | 상태를 사용자에게 제공할 출력으로 변환 | sum / count |

예를 들어 두 파티션에 [10,20]과 [100]이 있다면 부분 평균은 각각 15와 100이지만 전체 평균은 (30+100)/3 = 43.33이다. 57.5가 아니다.

```python
# IR 개념을 확인하는 독립 Python 예시
def merge(a, b):
    return (a[0] + b[0], a[1] + b[1])

parts = [(30, 2), (100, 1)]
s, n = merge(*parts)
assert (s, n) == (130, 3)
assert round(s / n, 2) == 43.33
```

분산 처리에는 연산의 결합 가능성이 필수다. 구간별 distinct count를 단순히 더하면 서로 겹치는 키 때문에 과대 계산된다. 집합을 합치거나 적합한 mergeable sketch를 사용해야 한다. 정확한 집합 대신 스케치를 쓰는 경우 오차와 메모리 사이의 trade-off도 피처 명세에 포함한다.

## 6. Sawtooth Window: 왜 최근 1시간이 항상 정확히 60분은 아닌가?

Chronon의 눈여겨볼 차별점은 [공식 Aggregations 문서](https://chronon.ai/Aggregations.html)에 소개된 Sawtooth Window다. 정확한 sliding window는 구간 벌어짐에 따라 만료할 이벤트까지 필요하고, hopping window만 사용하면 최신 미완료 구간을 놓칠 수 있다. Sawtooth는 과거 구간은 고정 폭으로 압축하고 최근 head를 반영한다.

<figure class="note-figure">
  <img src="{{ '/assets/diagrams/chronon-sawtooth-window.svg' | relative_url }}" alt="10시 37분에 1시간 피처를 조회할 때 sliding은 9시 37분부터, hopping은 9시 30분부터 10시 30분까지, sawtooth는 9시 30분부터 현재까지 집계하는 설명용 비교." width="480" height="345" loading="eager" decoding="async">
  <figcaption>그림 2. 원리 설명용으로 10분 hop을 가정했다. Sawtooth는 최신 이벤트를 포함하는 대신 오래된 창의 경계에 최대 hop 미만의 추가 시간이 생길 수 있다. 구현의 실제 resolution은 피처별로 검증한다.</figcaption>
</figure>

10:37에 1시간 집계를 조회하고 hop이 10분이라면 개념상:

- 정확한 sliding: [09:37, 10:37).
- 완료된 hopping bucket만 조회: [09:30, 10:30).
- sawtooth: [09:30, 10:37).

이때 09:30~09:37의 이벤트가 포함될 수 있다. 균일한 이벤트 발생을 가정하지 않으면 7분의 시간 차이가 7/60 정도의 값 오차라는 보장도 없다. 해당 구간에 이벤트가 집중됐다면 차이가 더 크다. 따라서 정밀한 윈도우가 꼭 필요한 피처는 boundary test를 하여 사용 가능성을 판단해야 한다.

### 6.1 코드로 추적하는 실제 합성 과정

[SawtoothOnlineAggregator.scala](https://github.com/airbnb/chronon/blob/63cfdf26c91022763504805eacf8dee910a25d61/aggregator/src/main/scala/ai/chronon/aggregator/windowing/SawtoothOnlineAggregator.scala)에서 배치 데이터는 `collapsed` 상태와 시간별 `tailHops`로 표현된다.

`lambdaAggregateIr`는 다음 흐름이다.

1. 배치 중간 상태를 복제해 결과 집계의 초기값으로 사용.
2. 조회 시점 이전이면서 배치 경계 이후의 스트림 행을 선택하여 결과 상태에 반영.
3. 조회 시각에 필요한 batch tail hop을 병합.
4. `lambdaAggregateFinalized`에서 집계 상태를 최종 출력값으로 변환.

타일 경로의 `lambdaAggregateIrTiled`는 개별 행 대신 시간별 집계 IR을 병합한다. 동일 파일의 tiled finalized 경로에는 mutation/reversal 지원에 대한 TODO가 남아 있다. 따라서 **타일링과 변경 가능한 원천의 조합은 별도 검증 대상**이다. 스트림 엔진 및 업데이트 semantics를 운영하려는 버전에 맞춰 점검할 필요가 있다.

### 6.2 왜 단순 완전 사전 집계와 다른가?

최종 피처를 모든 업데이트마다 계산해 latest KV만 읽으면 읽기 경로는 짧다. 하지만 여러 길이의 window를 유지하고 시간이 흐르는 것만으로 만료되는 이벤트까지 반영해야 한다. Chronon은 중간 상태를 저장하는 접근을 통해 일부 계산을 조회로 이동시키며, 긴 이력 전체를 매 요청에서 스캔하는 비용을 줄인다.

| 선택 | 읽기 비용 | 쓰기/상태 | 적합 조건 |
|---|---|---|---|
| 원시 이벤트 조회 | 이벤트 수에 따라 증가 | 비교적 단순 | 저빈도 키, 유연한 질의 |
| 부분 집계 + fetch-time merge | 상태 수와 크기에 좌우 | 배치/스트림 상태·경계 관리 | 긴 재사용 window |
| 최종값 사전 집계 | 작은 lookup | 만료, 재계산, 여러 window 유지 | 고정된 계약과 매우 낮은 지연 요구 |

Stripe의 Flink 타일 방식은 읽기 병합 부담을 더 줄이는 확장 사례다. 세부 구현과 운영 수치는 [Stripe Shepherd 심층 글]({{ '/notes/stripe-shepherd-tiled-aggregation/' | relative_url }})에 정리했다.

## 7. Fetcher: 모델이 피처를 요청하면 어떤 일이 일어날까?

Fetcher는 학습용 Join을 온라인에서 그대로 Spark SQL로 실행하는 서비스가 아니다. 온라인 조회에 맞게 구성된 KV 데이터셋과 중간 집계 상태를 사용한다.

공개 구현 [FetcherBase.scala](https://github.com/airbnb/chronon/blob/63cfdf26c91022763504805eacf8dee910a25d61/online/src/main/scala/ai/chronon/online/FetcherBase.scala)에서 Join 요청을 분해하고 다시 조합하는 과정을 확인할 수 있다.

1. `fetchJoin`: 요청한 Join의 메타데이터를 가져와 JoinPart별 GroupBy 요청으로 분해한다.
2. key mapping을 적용하고 필요한 키가 누락된 요청을 구분한다.
3. `fetchGroupBys`: GroupByServingInfo에 맞춰 각각의 key를 인코딩하고 적절한 배치/스트림 KV 요청을 구성한다.
4. 여러 요청을 KVStore.multiGet으로 전달한다. 동기식 순차 단건 조회에 대한 설계 부담을 줄이는 추상화다.
5. 배치 최종값만 필요한지, 배치 IR과 스트림 데이터를 조합할지 분기한다.
6. GroupBy 결과를 원래 Join 요청에 붙이고 피처 이름을 일관되게 결합한다.

확장된 [Fetcher.scala](https://github.com/airbnb/chronon/blob/63cfdf26c91022763504805eacf8dee910a25d61/online/src/main/scala/ai/chronon/online/Fetcher.scala)는 내부 GroupBy와 ExternalPart를 조합하고 파생 연산 및 모델 변환을 지원하며 로깅·통계를 처리한다.

실제 코드에는 `atMillis` 옵션도 있으나 오래된 요청 시각을 무한히 되돌아 읽을 수 있다는 뜻은 아니다. 가령 읽은 배치 상태의 종료 시각보다 이전 시각은 temporal 경로에서 처리할 수 없을 수 있다. 정확한 역사 재생성은 원천 기반 backfill과 응답 기록의 역할이다.

### 7.1 배치 기준 시각이 메타데이터와 어긋나면?

이 릴리스의 FetcherBase에는 `effectiveBatchEndTs`라는 구분이 있다. 새 배치 데이터가 먼저 도착했지만 Fetcher에는 이전 serving info가 캐시돼 있을 수 있으며, 반대로 이전 스냅샷을 다시 게시하는 롤백도 가능하다.

실제 읽은 배치 데이터의 timestamp를 우선 사용하여 조회 기준을 결정하고 mismatch 또는 rollback을 계측한다. 요청한 스트림 범위보다 오래된 배치가 반환되어 범위가 부족한 경우 다시 필요한 범위를 조회하는 처리도 코드에 존재한다.

이것은 단순히 배치 테이블과 스트림 테이블을 합친다고 해결되지 않는 문제다. 배치 데이터의 기준과 실제 가용성, 메타데이터의 기준이 다를 수 있으므로 다음 항목을 별도 관리해야 한다.

- snapshot logical cutoff
- upload completion time
- metadata version
- streaming offset/revision
- 실제 요청에 사용된 batchEnd

## 8. 온라인 저장소를 결정하는 방법

Chronon은 스토리지 엔진 자체를 제공하는 DB가 아니다. [Api.scala](https://github.com/airbnb/chronon/blob/63cfdf26c91022763504805eacf8dee910a25d61/online/src/main/scala/ai/chronon/online/Api.scala)의 KVStore 인터페이스에는 데이터셋 생성, multiGet, multiPut, bulkPut 등이 정의되어 있다.

[Online Integration](https://docs.chronon.ai/setup/Online_Integration.html)에서 range 조회 및 시간별 값의 의미를 설명한다.

특정 DB를 사용할 수 있다는 사실과 피처 플랫폼의 요구를 만족한다는 사실은 다르다. 어댑터는 단순 key-value lookup뿐 아니라 실제 사용하는 온라인 방식에 맞는 시간 기준 조회, 직렬화, 배치 저장, 동시 갱신을 다뤄야 한다.

| 저장소 검토 항목 | 확인할 질문 |
|---|---|
| 조회 | 엔터티 여러 개를 한 요청으로 batch fetch하는가? |
| 시간 범위 | 필요한 시간 범위의 이벤트/타일을 효율적으로 읽을 수 있는가? |
| 갱신 | replay·비동기 재시도에서 오래된 상태가 최신 상태를 덮지 않는가? |
| TTL | 가장 긴 window와 backup/backfill 요구를 충족하는가? |
| 스키마 | key, 컬럼 타입, IR 직렬화가 버전 간 호환되는가? |
| 운영 | hot key, bulk upload, timeout, 장애 복구를 견디는가? |

README의 MongoDB quickstart는 연결 패턴의 예이다. 운영용 각 DB의 성능이나 완전한 어댑터 제공 여부를 보장하지는 않는다. 온라인 KV에 최종값만 저장하는 플랫폼의 인터페이스를 Chronon의 모든 temporal GroupBy에 그대로 적용하기는 어렵다.

## 9. 정합성 검증: 논리적인 PIT와 실제 서비스 응답

Chronon의 [Online Offline Consistency](https://docs.chronon.ai/test_deploy_serve/Online_Offline_Consistency.html) 문서는 실제 서빙 요청의 키·시간·응답을 기록하고 동일한 키와 시간을 left observation으로 사용하는 backfill을 계산한 뒤 비교하는 방법을 설명한다.

스트림 지연과 배치 업로드 지연으로 100% 동일하지 않을 수 있음을 문서 자체가 명시한다.

앞의 t=30 예제를 코드로 확인할 수 있다.

```python
# 합성 fixture: 발생 시점, 가용 시점, 값
xs = [(10, 10, 100), (25, 35, 50), (40, 40, 30)]

def event_pit(t, w):
    return sum(v for ts, avail, v in xs if t-w <= ts < t)

def available_pit(t, w):
    return sum(v for ts, avail, v in xs
               if t-w <= ts < t and avail <= t)

assert event_pit(30, 30) == 150
assert available_pit(30, 30) == 100
assert available_pit(45, 30) == 80
```

여기서 available_pit은 물리적 가용성만 모형화한 설명용 함수다. 실제 조회 실패나 fallback, 캐시 등이 있으면 가용 이벤트 기반 결과와 반환 값이 또 달라진다. 모델이 실제로 어떤 값을 사용했는지 정확한 감사가 필요하다면 로그의 반환 벡터·버전·상태를 보존해야 한다. 이는 이후 발생할 재계산이 당시 값을 덮어쓰지 않도록 하기 위한 별도 설계다.

### 9.1 운영 지표는 세 갈래로 나눈다

| 계층 | 의미 있는 지표 | 점검 예 |
|---|---|---|
| 데이터 계산 | event-to-visible p95/p99, 지각/중복 이벤트, source backlog | 최신 이벤트가 언제 조회 가능한가? |
| 온라인 serving | fetch p95/p99, 요청당 KV fan-out·바이트, timeout/null/exception | 활동량이 큰 키에서 느려지는가? |
| 시간 정합성 | offline-online mismatch, numeric delta, snapshot upload lag, version mismatch | 값이 달라진 원인과 영향 범위가 무엇인가? |

p99 response latency와 freshness의 시간 구간은 완전히 다르다. 응답이 빨라도 데이터가 오래됐을 수 있다. mismatch도 단일 숫자로 판단하지 말고 피처별, 키 그룹별, 스냅샷 변경 경계 전후로 쪼개야 한다. null은 정상적으로 값이 없는 것인지 실패인지 구별한다.

## 10. 추천과 FDS에 적용한다면

### 10.1 추천 모델

추천 후보 생성이나 랭킹에는 서로 다른 시간 특성의 피처가 필요하다.

| 피처 | 계산 경로 후보 | 이유 |
|---|---|---|
| 아이템 카테고리·정적 속성 | 스냅샷 엔터티 | 갱신 빈도가 낮고 재사용 가능 |
| 최근 클릭 횟수, 검색/조회 집계 | temporal 이벤트 집계 | 최신 의도 반영 |
| 행동 순서 및 사용자 임베딩 | 시퀀스 그룹, 모델 변환 | 집계값만으로는 순서를 알 수 없음 |
| 사용자-아이템 교차 피처 | 복합 키 또는 Join의 파생 계산 | 현재 후보와 개인화 신호 조합 |

후보가 100개라면 사용자 단위 피처를 후보마다 100번 읽지 않고 공통 입력을 재사용할 수 있도록 서빙 계약을 설계해야 한다. 반면 후보별 교차 피처는 배치 조회와 데이터 크기 제한이 중요하다. NRT ModelTransform과 Push Mode는 [Airbnb 실시간 임베딩 갱신 글]({{ '/notes/airbnb-chronon-realtime-recommender/' | relative_url }})에서 자세히 다뤘다.

### 10.2 FDS

FDS에서는 모델 요청 시각과 거래의 확정·정정 시각을 명확히 분리한다. 예측 피처가 지연됐거나 없을 때 처리 방식도 모델 정책의 일부분이다. 정상 0과 장애로 계산 불가한 null을 동일하게 처리하면 잘못된 예측으로 이어질 수 있다.

| 피처 | 검토할 시간/계산 의미 |
|---|---|
| 최근 활동 횟수/합계 | 윈도우 시작·끝 포함 여부, 지각 및 중복 |
| 가변 엔터티 속성 | CDC 변경 전후, 삭제 처리 |
| 배치 위험 요약 지표 | logical snapshot과 실제 온라인 가용 시간을 분리 |
| 모델별 파생 피처 | 변환 버전, 실패/누락 상태, 시간대 |

가장 중요한 것은 모델이 어떤 version의 피처를 읽었는지 재현하는 것이다. 민감한 데이터는 최소 보관·접근 제어·필요 시 샘플링하고, 운영 지표에는 불필요한 식별 정보를 포함하지 않는다.

## 11. Feast와 비교하면 무엇이 다른가?

두 프로젝트 모두 피처 저장·오프라인 학습·온라인 조회를 추상화한다. Feast가 계산을 전혀 수행하지 못한다는 설명은 부정확하다. 공식 최신 개발 문서에는 Compute Engine 및 변환·집계, FeatureView DAG도 설명되어 있다. 분석 시점의 설계 강조점으로 비교한다.

| 비교 | Feast | Chronon |
|---|---|---|
| 주요 선언 단위 | FeatureView, Entity, FeatureService | Source, GroupBy, Join |
| 계산 | 기존/파생 FeatureView, pluggable Compute Engine | 시간 집계 명세와 공통 집계 엔진 |
| 온라인 기본 모델 | 최신 피처 값의 접근 및 변환 | snapshot 최종값 또는 temporal IR 병합 |
| 역사 데이터 | feature timestamp 기반 PIT retrieval | 관측 시점마다 원천 기반 window 재계산 |
| 인프라 통합 | offline/online store 및 compute adapter | Spark, streaming, orchestration, KV 구현 |
| 선택 기준 | 이미 잘 만들어진 피처의 표준 접근이 필요한가? | 계산을 통합하고 시간 집계 및 backfill을 재사용할 필요가 큰가? |

공식 [Feast FeatureView](https://docs.feast.dev/getting-started/concepts/feature-view), [Compute Engine](https://docs.feast.dev/master/reference/compute-engine), [PIT joins](https://docs.feast.dev/v0.50-branch/getting-started/concepts/point-in-time-joins)를 참고했다.

프로젝트 능력은 릴리스별로 확인해야 한다.

Chronon의 중요한 장점은 모델 입력의 시간 의미와 계산을 한곳에서 관리한다는 것이다. 반대로 조직의 기존 데이터 플랫폼을 연결해야 하며 집계 표현력과 어댑터 및 streaming 안정성의 검증 비용이 있다. 원시 피처가 다양하고 사용자별 계산이 자유로운 환경에서는 곧바로 모든 계산을 Chronon으로 이전하기보다 신규 피처의 표준 계약을 먼저 실험하는 편이 합리적이다.

## 12. 적용 여부를 어떻게 검증할까?

기능 체크리스트보다 작은 end-to-end 실험으로 먼저 검증한다.

| 단계 | 실험 | 완료 기준 예시 |
|---|---|---|
| 1 | 동일 이벤트를 역사 테이블과 스트림으로 공급 | 이벤트 ID와 시간 계약 일치 |
| 2 | GroupBy 한 개, 1시간/7일 피처 정의 | 컴파일 및 출력 스키마 확인 |
| 3 | 관측 엔터티·시간 10개로 Join backfill | 수작업 또는 독립 계산과 비교 |
| 4 | 배치 적재 후 연속 이벤트 발행 | 기대하는 값이 online fetch에 반영 |
| 5 | 늦은 이벤트, 중복, batch refresh 중 조회 | mismatch 원인 및 회복 확인 |
| 6 | 실제 온라인 응답 로그로 backfill | 일치/불일치 지표와 데이터 가용성 차이 확인 |
| 7 | hot key, 병렬 키, 여러 JoinPart 부하 | p99 목표 및 비용을 자체 측정 |
| 8 | 새 피처 버전과 스키마 변경·롤백 | 잘못된 IR/스키마 재사용 방지 |

실험에는 공개 Quickstart를 참고하되 합성 데이터로 구성한다. 벤치마크에는 데이터 규모, 이벤트 및 요청 분포, 히스토리 길이, store/compute 사양, cold start와 warm cache 조건을 기록한다. 단순 QPS만 측정하거나 offline 성능을 serving latency로 해석하지 않는다.

### 12.1 자체 플랫폼에 가장 먼저 가져올 설계 원칙

1. 피처 정의와 모델이 소비하는 계약을 분리하고 명세를 버전 관리한다.
2. 배치와 온라인에서 **같은 집계 의미**를 검증한다.
3. 시간 가용성과 계산 기준, 실제 반환 결과를 구분한다.
4. 선언적 명세의 등록을 곧바로 운영 배포로 보지 않는다.
5. 피처 특성에 따라 저장 방식과 갱신 전략을 다르게 선택한다.

## 13. 복습 질문과 다음 학습

- EventSource와 EntitySource의 차이는 무엇이며 UPDATE/DELETE를 수반하는 원천에서는 어떤 상태가 필요한가?
- 같은 GroupBy를 여러 모델에서 공유한다면 Join은 어떤 계약 역할을 하는가?
- Temporal 피처에서 30일치 이벤트를 스트림에 모두 replay하지 않고 어떻게 초기화하는가?
- IR에 평균 값만 저장하면 왜 잘못되는가?
- Sawtooth Window에서 오래된 경계 일부가 포함되는 대신 무엇을 얻는가?
- batchEnd가 메타데이터와 다를 때 왜 실제 배치 기준을 보존해야 하는가?
- 과거 backfill 값과 실제 온라인 응답이 다르다면 어떤 지표를 확인할까?
- 동일 Python DSL이라는 사실만으로 임의 Python UDF의 배치/스트림 의미가 동일하다고 볼 수 없는 이유는?

**심화 실험:** 6개의 고정 관측 시각과 가용 지연이 있는 합성 이벤트를 만든다. 원시 exact sliding 집계, 10분 hop의 sawtooth 근사 집계, 실제 가용 시간 기준 집계를 각각 계산한다. 차이가 난 구간을 표시하고, 경계 오차와 데이터 도착 지연을 분리한다. 이후 Chronon Quickstart의 동일 사례와 결과를 비교하면 어떤 정확성 계약을 플랫폼이 제공해야 하는지 판단할 수 있다.

## 참고 자료

### 공식 문서 및 사례
- [Chronon GitHub](https://github.com/airbnb/chronon), [0.0.117 릴리스 커밋](https://github.com/airbnb/chronon/commit/63cfdf26c91022763504805eacf8dee910a25d61)
- [Airbnb: Chronon 선언적 피처 엔지니어링](https://airbnb.tech/data/chronon-a-declarative-feature-engineering-framework/), [오픈소스 공개](https://airbnb.tech/data/chronon-airbnbs-ml-feature-platform-is-now-open-source/)
- [Source](https://chronon.ai/authoring_features/Source.html), [GroupBy](https://docs.chronon.ai/authoring_features/GroupBy.html), [Join](https://chronon.ai/authoring_features/Join.html), [StagingQuery](https://chronon.ai/authoring_features/StagingQuery.html)
- [Aggregations 및 Sawtooth](https://chronon.ai/Aggregations.html), [Control Plane](https://docs.chronon.ai/setup/Overview.html), [Online Integration](https://docs.chronon.ai/setup/Online_Integration.html), [Online Offline Consistency](https://docs.chronon.ai/test_deploy_serve/Online_Offline_Consistency.html)

### 소스 읽기 순서 (고정 커밋)
1. [api.thrift](https://github.com/airbnb/chronon/blob/63cfdf26c91022763504805eacf8dee910a25d61/api/thrift/api.thrift): 엔터티 및 GroupByServingInfo 계약
2. [compile.py](https://github.com/airbnb/chronon/blob/63cfdf26c91022763504805eacf8dee910a25d61/api/py/ai/chronon/repo/compile.py): 피처 정의 → 실행용 설정
3. [Join.scala](https://github.com/airbnb/chronon/blob/63cfdf26c91022763504805eacf8dee910a25d61/spark/src/main/scala/ai/chronon/spark/Join.scala): offline backfill 및 bootstrap
4. [RowAggregator.scala](https://github.com/airbnb/chronon/blob/63cfdf26c91022763504805eacf8dee910a25d61/aggregator/src/main/scala/ai/chronon/aggregator/row/RowAggregator.scala), [SawtoothOnlineAggregator.scala](https://github.com/airbnb/chronon/blob/63cfdf26c91022763504805eacf8dee910a25d61/aggregator/src/main/scala/ai/chronon/aggregator/windowing/SawtoothOnlineAggregator.scala): 집계 상태와 합성
5. [Api.scala](https://github.com/airbnb/chronon/blob/63cfdf26c91022763504805eacf8dee910a25d61/online/src/main/scala/ai/chronon/online/Api.scala), [FetcherBase.scala](https://github.com/airbnb/chronon/blob/63cfdf26c91022763504805eacf8dee910a25d61/online/src/main/scala/ai/chronon/online/FetcherBase.scala), [Fetcher.scala](https://github.com/airbnb/chronon/blob/63cfdf26c91022763504805eacf8dee910a25d61/online/src/main/scala/ai/chronon/online/Fetcher.scala): 스토리지 계약과 온라인 조회

관련 학습: [FeatInsight 실시간 피처 플랫폼]({{ '/notes/featinsight-realtime-feature-platform/' | relative_url }}), [Stripe Shepherd]({{ '/notes/stripe-shepherd-tiled-aggregation/' | relative_url }}), [Airbnb Chronon 임베딩 갱신]({{ '/notes/airbnb-chronon-realtime-recommender/' | relative_url }}).

이 글의 합성 값과 윈도우 도식은 설명용이다. 실제 성능 및 설정별 시간 경계는 사용하는 릴리스와 데이터 환경에서 확인해야 한다.
