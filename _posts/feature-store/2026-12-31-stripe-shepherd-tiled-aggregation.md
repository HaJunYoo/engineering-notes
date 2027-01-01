---
title: "Stripe Shepherd: Flink 타일 집계로 이상거래 탐지 피처를 빠르게 서빙하기"
description: "Stripe의 공개 사례와 Chronon의 Flink 구현을 바탕으로 타일 사전 집계, 온라인 스토어 비용 분리, 피처 배포와 시간 정합성을 살펴본다."
tags: [Feature Store, Chronon, Flink, FDS, 스트리밍, 데이터 엔지니어링]
track: feature-store
study_order: 40
level: "심화"
study_minutes: 20
short_title: "Stripe Shepherd: 타일 집계"
quick_example: "한 시간 거래 건수를 매 요청마다 원시 거래 전체에서 세는 대신, 작은 시간 구간별 건수를 미리 저장해 합산할 수 있다. 단, 요청 경계가 타일 경계와 다를 때는 보정이 필요하다."
takeaways:
  - "타일은 시간 구간별 집계 상태로, 읽기 작업 일부를 쓰기 경로로 이동한다."
  - "타일 경계·늦게 도착한 이벤트·상태 복구까지 고려해야 정확한 윈도우가 된다."
  - "Freshness, 조회 지연, 상태·저장 비용과 실제 반환값 정합성을 따로 검증한다."
reading_route: "먼저 1–3절(타일 비교·계산 예제). 심화 4–7절(코드·저장소·배포·가용성). 8–10절에서 근거와 운영 판단."
glossary:
  - term: "Tile"
    definition: "정해진 시간 구간에 대해 미리 계산한 부분 집계 상태."
  - term: "Rolling window"
    definition: "조회 기준 시점에 맞춰 이동하는 시간 집계 범위."
  - term: "Materialization"
    definition: "계산한 피처 또는 상태를 조회 가능한 저장소에 실제 기록하는 과정."
---

## 1. 핵심 질문: 피처의 집계는 언제 수행해야 할까?

최근 한 시간 동안 발생한 거래 건수를 즉시 제공해야 한다고 하자. 매 요청마다 거래 이력을 조회해서 집계하면 정확한 경계까지 계산할 수 있지만, 활동량이 많은 엔터티일수록 요청 비용이 커진다. 반대로 한 시간 집계 결과를 계속 저장해 두면 조회는 빠르지만 시간이 흘러 윈도우에서 빠지는 이벤트까지 관리해야 한다.

Stripe의 Shepherd는 [2024년 4월 15일 공개 기술 글](https://stripe.dev/blog/shepherd-how-stripe-adapted-chronon-to-scale-ml-feature-development)에서 설명한 Chronon 기반 피처 플랫폼이다.

이 사례의 핵심은 **이벤트를 일정 시간 단위의 부분 집계 상태(tile)로 변환하고, 조회 시 그 상태들을 합치는 것**이다. 배치·실시간 피처를 같은 명세로 개발하되, 저장소와 계산 경로의 비용 특성은 분리한다.

<figure class="note-figure">
  <img src="{{ '/assets/diagrams/shepherd-tiled-aggregation.svg' | relative_url }}" alt="왼쪽은 이벤트를 저장한 뒤 요청 시 집계하고, 오른쪽은 Flink에서 시간 구간별 부분 집계를 저장한 뒤 요청 시 병합하는 구조." width="480" height="455" loading="eager" decoding="async">
  <figcaption>그림 1. 원문과 Chronon 공식 문서에 기반한 설명용 비교도. 조회 측 병합 대상은 이벤트 N개에서 타일 K개로 감소한다. 타일 경계가 정확한 요청 경계와 일치하는 경우를 단순화했다.</figcaption>
</figure>

## 2. 왜 FDS에서는 freshness와 latency를 따로 측정해야 하는가

FDS(Fraud Detection System)는 모델 호출 시점에 피처를 읽는다. 이때 빠르게 반환된 값이 신선하다는 보장은 없다. 시스템은 두 구간을 별도로 관찰해야 한다.

| 개념 | 측정 예 | 실패 사례 |
|---|---|---|
| Feature serving latency | 피처 요청 시작 → 응답 | 일부 키만 느려져 전체 모델 호출을 지연 |
| Event-to-visible freshness | 이벤트 발생 → 피처 조회에 반영 | 응답은 5ms이나 수분 전 집계값을 반환 |
| Feature completeness | 필요한 피처 중 정상 제공 비율 | 정상적인 0과 조회 실패로 인한 null이 혼동 |
| Feature consistency | 같은 계약으로 계산한 학습/서빙 값의 차이 | 계산식·가용 시각·버전 차이 |

일례로 이벤트 발생 시각이 10:00:00이고 Kafka에 도달한 시각이 10:00:00.100, Flink 상태 갱신이 .160, 저장소에서 읽을 수 있는 시점이 .250이면 end-to-end freshness는 250ms다. 별도의 10:00:01 요청에서 8ms에 응답했다고 해서 freshness도 8ms인 것은 아니다. 이 수치는 설명용이며 Stripe 실측값이 아니다.

## 3. Untiled와 tiled: 비용을 읽기에서 쓰기로 이동

### 3.1 요청 시 원시 이벤트 집계

단순한 설계는 엔터티 키와 이벤트 시간으로 원시 이벤트를 조회하고, 요청에서 요구하는 창 내의 값을 직접 계산한다. 데이터 규모가 작고 피처 종류가 다양할 때는 구현이 비교적 직관적이다.

그러나 동일한 엔터티를 여러 요청이 조회하면 거의 같은 범위의 이벤트를 반복적으로 읽고 처리한다. 요청 빈도와 이벤트 빈도가 모두 높은 키에서 읽기 부하가 집중되며, 키별 편차 때문에 평균 응답 시간이 양호해도 p99가 나빠질 수 있다.

### 3.2 시간 타일로 나누기

타일은 최종 피처 값이 아니라 병합 가능한 중간 상태(IR, Intermediate Representation)이다. 예를 들어 5분 단위 타일을 사용하면 다음과 같은 상태를 저장할 수 있다.

| 타일 구간 (UTC, 예시) | count | sum |
|---|---:|---:|
| 10:00~10:05 | 7 | 350 |
| 10:05~10:10 | 11 | 660 |
| 10:10~10:15 | 5 | 190 |
| 10:00~10:15 병합 | 23 | 1,200 |

15분 전체의 평균은 1,200 / 23 ≈ 52.17이다. 각 타일 평균의 산술 평균은 약 49.33으로 잘못된 값이 된다. 따라서 AVG를 지원하려면 개별 평균이 아니라 count 및 sum을 저장해야 한다.

```python
# 개념 검증 예시: Chronon API가 아닌 독립적인 Python 코드.
tiles = [(7, 350), (11, 660), (5, 190)]
count = sum(n for n, _ in tiles)
total = sum(s for _, s in tiles)
avg = total / count if count else None
assert count == 23 and total == 1200
assert round(avg, 2) == 52.17
```

직접 설계할 때는 이벤트를 그룹별 상태로 변환하는 함수, 두 상태를 합치는 함수, 최종 상태를 피처 값으로 바꾸는 함수를 분리한다. 이 계약이 맞으면 배치와 스트림에서 다른 분할 순서로 집계하더라도 같은 결과를 얻을 수 있다. 부동소수점 오차나 근사 스케치 오차는 별도 허용범위를 둔다.

| 피처 종류 | 중간 상태 | 주의할 점 |
|---|---|---|
| COUNT, SUM | 정수, 합계 | 중복 이벤트 방지 |
| AVG | (sum, count) | 평균의 평균 금지 |
| MAX, MIN | 극값 | 삭제·수정 시 이전 극값만으로 복원 불가 |
| LAST | (event time, tie-breaker, value) | 동시간 이벤트의 결정적 순서 |
| DISTINCT COUNT | 집합 또는 병합 가능한 스케치 | 정확 집합의 크기, 근사 오차 |
| 분포/분위수 | 병합 가능한 분포 상태 | 타일별 p99의 평균은 전체 p99가 아님 |

### 3.3 작업량을 계산해 보기

가상의 한 엔터티에서 초당 20건의 이벤트가 발생한다고 하자. 1시간 윈도우에는 72,000건이 포함된다. 5분 단위 타일을 만들면 정렬된 한 시간 구간을 12개 상태로 표현할 수 있다. 단순 COUNT에 대해 요청에서 읽고 합치는 항목 수가 6,000분의 1로 감소하는 셈이다.

이것은 항목 수의 계산이지 지연시간 개선 배율이 아니다. 저장 값의 바이트 크기, 네트워크 왕복 횟수, KV의 배치 조회, 직렬화 및 상태 병합 비용도 측정해야 한다. 쓰기 경로에는 상태 관리와 추가 연산이 생긴다.

### 3.4 중요한 한계: 임의 시간의 rolling window

요청이 10:17에 들어오고 윈도우 길이가 15분이면 실제 범위는 [10:02, 10:17)이다. 5분 타일 중 두 끝 구간은 경계에 걸린다. 10:00~10:05 타일 전체를 사용하면 10:02 이전 값이 포함된다.

정확성이 필요할 때의 대표적인 설계 선택은 다음과 같다.

- 완전히 포함되는 타일을 병합하고, 경계에 걸친 타일만 세밀한 원시 이벤트 또는 더 작은 집계 단위로 처리한다.
- 계약 자체를 정렬된 윈도우로 정의한다. 대신 최대 Δ에 가까운 시간 경계 차이를 허용해야 한다.
- 별도의 슬라이딩 집계 상태와 만료 메커니즘을 관리한다. 지원하는 윈도우 길이가 제한적일 때 고려할 수 있다.

위는 일반적인 설계 대안이다. Stripe가 위 세 방법 중 특정 방법을 그대로 사용한다고 가정해서는 안 된다. 실제 Chronon의 경계, accuracy 설정, 타일 크기 및 지원 집계는 버전을 고정해 테스트해야 한다. 관련 [Tiled Architecture](https://docs.chronon.ai/Tiled_Architecture.html) 문서를 참고한다.

## 4. Chronon의 Flink 코드에서 찾아보기

[공개 FlinkJob.scala](https://github.com/airbnb/chronon/blob/main/flink/src/main/scala/ai/chronon/flink/FlinkJob.scala)의 main 브랜치를 2026년 12월 31일 기준으로 읽었다. 특히 `runGroupByJob`과 `runTiledGroupByJob`을 비교하면 다음 구조를 확인할 수 있다.

| 단계 | 코드에서 찾을 이름 | 설계 역할 |
|---|---|---|
| 필드 변환 | SparkExpressionEvalFn | 같은 명세에서 projection/filter 적용 |
| 시간 추출 | assignTimestampsAndWatermarks | 이벤트 시각과 순서 지연 처리 |
| 그룹 상태 | keyBy, TumblingEventTimeWindows | 엔터티·타일별로 분리 |
| 상태 갱신 | FlinkRowAggregationFunction | 부분 집계 상태 유지 |
| 출력 제어 | AlwaysFireOnElementTrigger / BufferedProcessingTimeTrigger | 매 이벤트 갱신 또는 버퍼링 |
| 지각 데이터 관측 | sideOutputLateData, LateEventCounter | 집계 범위를 벗어난 지각 이벤트 계측 |
| 저장 | TiledAvroCodecFn, AsyncKVStoreWriter | IR 직렬화 및 비동기 KV 쓰기 |

Stripe는 Spark SQL 표현식의 행 단위 변환을 Flink에서도 사용할 수 있게 구현했다. Spark 배치와 Flink 스트림에서 계산식을 따로 복사하지 않는 접근이다. 단, 임의의 Spark SQL 집계나 조인, 사용자 정의 함수 전체를 그대로 Flink에서 실행할 수 있다고 해석하면 안 된다. 실제 지원 범위와 타입 변환, null 처리, 시간대 및 함수 결정성을 검증해야 한다.

[Chronon on Flink](https://docs.chronon.ai/setup/Flink.html)는 connector를 실험적 기능으로 설명한다. 공개 코드의 기본 trigger는 이벤트마다 출력하고, 대안으로 쓰기 빈도를 줄이는 버퍼링 trigger를 설명한다. 운영 버전에서 이 설정이 어떻게 노출되는지는 별도 확인 대상이다.

### 4.1 상태 복구가 저장소 정합성까지 보장하는가

Flink checkpoint로 연산 상태가 정상 복구되어도 외부 KV 쓰기가 자동으로 정확히 한 번의 의미를 갖는 것은 아니다. 예를 들어 새 타일 상태 count=11을 보냈지만 네트워크로 응답을 받지 못해 재시도할 수 있다. 더 오래된 count=10 비동기 요청이 나중에 완료될 수도 있다.

따라서 자체 설계에서는 이벤트 ID 중복 제거, 타일의 revision 또는 소스 offset 관리, 조건부 overwrite를 함께 검토한다. 복구 시 이전 epoch에서 나온 쓰기가 새 상태를 덮어쓰지 않도록 fencing도 필요하다. 이 방법들은 운영 설계의 제안이며 Stripe 내부 구현을 재현한 것이 아니다.

## 5. 저장소를 하나로 통일할 필요는 없다

Stripe는 갱신 형태가 서로 다른 두 KV 저장 경로를 갖췄다. 대규모 배치 적재 후 주로 읽히는 값은 비용 효율적인 저장 경로로, 빈번하게 수정되는 실시간 값은 분산 memcache 계열 경로로 분리했다고 공개했다.

두 저장소가 있다면 핵심은 제품 이름이 아니라 데이터 계약이다. 예를 들어 배치 기준 시각 B 이전의 데이터는 배치 상태, B 이후의 이벤트는 스트림 타일이 담당한다고 가정한다. 값 병합은 단순 덧셈이 아니라 다음 조건을 모두 만족해야 한다.

- 배치 스냅샷과 스트림 양쪽에 같은 이벤트가 중복 포함되지 않는다.
- 스냅샷 기준 시각과 실제 게시 시각을 분리한다.
- 백필 뒤 새 스냅샷을 게시할 때 이전 스트림 갱신을 잃지 않는다.
- 양쪽 상태의 집계 스키마·피처 정의 버전이 호환된다.

이 규칙을 만족하지 않으면 저장소가 각각 정상이어도 최종 피처 값은 틀릴 수 있다.

## 6. 피처 정의에서 배포까지: Control Plane

Chronon은 Source, GroupBy, Join 등 선언적인 개념을 사용한다. [Control Plane 문서](https://docs.chronon.ai/setup/Overview.html)와 [Deploy 문서](https://docs.chronon.ai/test_deploy_serve/Deploy.html)에 따르면 저장소의 피처 명세를 배포하면 구성에 따라 배치 업로드, 실시간 갱신, 학습 데이터, 메타데이터 적재 및 정합성 점검 작업이 만들어진다.

Stripe는 이런 흐름을 사내 Airflow 및 Iceberg 기반 데이터웨어하우스와 연결했다고 보고했다. 이는 Chronon의 모든 버전이 Stripe의 통합 방식과 동일하다는 의미는 아니다.

피처 플랫폼을 자체 구축한다면 각 단계의 입력과 결과를 명확히 분리하는 것이 유용하다. 다음은 공개 개념을 참고해 구성한 설계 예시이며 실제 Stripe 설정 형식은 아니다.

```yaml
feature_group: purchase_metrics_v1
entity_keys: [account_key]
source:
  offline: purchase_history
  stream: purchase_events
time:
  event_time: occurred_at
  window: 15m
  tile: 5m
  boundary: aligned
aggregation:
  - {name: purchase_count, op: count}
  - {name: purchase_amount_sum, op: sum, field: amount}
serving:
  version: 1
  missing_policy: explicit_null
```

이 명세가 Git에 들어갔다고 해서 online deployment가 성공한 것은 아니다. 플랫폼은 검증 → 빌드된 명세 → 배치/스트림 작업 배포 → cold start/backfill → 스테이징 조회 비교 → serving 버전 전환을 각각 추적할 수 있어야 한다. 특히 이전 버전으로 돌아갈 수 있는 조건과 데이터 상태의 호환성을 따로 확보한다.

## 7. 시간 가용성: 배치가 늦었다면 학습 데이터는 무엇을 써야 하나?

밤 12시에 계산 기준이 바뀌는 배치 피처가 실제 온라인 스토어에 03:00에 게시된다고 가정하자.

| 시각 | 상황 | 실제 서빙 가능한 버전 |
|---|---|---|
| 00:00 | 새 스냅샷 기준 시각 | 전날 버전 |
| 01:30 | 모델 요청 | 전날 버전 |
| 03:00 | 배치 적재·검증 완료 | 새 버전 |
| 04:00 | 모델 요청 | 새 버전 |

학습 데이터를 재계산할 때 기준 시각이 00:00이라는 이유로 01:30 요청에 새 값을 붙이면 실제 당시에는 볼 수 없었던 데이터가 학습에 사용된다. event time에 기반한 PIT(Point-in-Time) join에 더해 available time, 또는 실제 반환된 버전을 고려해야 하는 이유다.

Stripe는 SEPA 이상거래 모델 개발 중 배치 가용 지연을 학습 데이터에 반영하는 기능과 정합성 모니터링을 마련했다고 설명한다. Chronon의 [Online Offline Consistency 문서](https://docs.chronon.ai/test_deploy_serve/Online_Offline_Consistency.html)는 실제 조회 응답과 타임스탬프를 기록하고 오프라인 재계산 값과 비교하는 접근을 설명한다.

로깅은 무조건 전체 원시 값을 영구 보관하라는 뜻이 아니다. 데이터 민감도에 맞춰 샘플링·접근 제어·보존 기한을 정하고, 정확한 증적이 필요한 요청에는 피처 버전과 반환 상태 등 필요한 필드를 보존한다.

## 8. 공개 결과는 어디까지 해석할 수 있을까?

| 공개 관측 | 출처 및 조건 | 해석 |
|---|---|---|
| p99 feature freshness 150ms | Stripe 2024-04-15, Streaming jobs | Flink 적용 후 갱신 지표. 요청 latency와 다름 |
| 초기 tiling 후 feature serving latency 33% 감소 | Chronon 공식 Tiled Architecture, Tiling Use Cases | 해당 초기 적용의 결과. 백분위·부하 상세 조건 미공개 |
| SEPA fraud model 200개 초과 피처 | Stripe 글, Building a SEPA fraud model | 배치 전용과 스트리밍 혼합 |
| 기존 모델보다 연간 수천만 달러 규모의 추가 사기 방지 | Stripe 글, 도입부 및 SEPA 사례 | 기업 발표 결과. 동일 조건의 재현 실험이나 개인별 효과가 아님 |

이 수치를 자체 시스템 SLO로 채택할 근거는 충분하지 않다. p99 freshness와 p99 latency는 각각의 정의, 측정 구간, 트래픽 분포가 달라 직접 비교할 수 없다. 이 글에서는 성능 벤치마크를 독립적으로 재현하지 않았다.

## 9. 기술 선택 기준과 관측 지표

| 전략 | 적합한 상황 | 주요 위험 |
|---|---|---|
| 원시 이벤트 조회 | 짧은 범위, 낮은 조회량, 다양한 계산 | hot key의 p99·읽기 비용 |
| 증분 타일 | 재사용되는 넓은 범위, 병합 가능한 집계 | 경계·지각 이벤트·상태 크기 |
| 최종값 사전 집계 | 고정된 피처·낮은 응답 시간 요구 | 만료 및 여러 윈도우 유지 비용 |
| 배치 스냅샷 | 갱신 지연이 허용되는 피처 | 데이터 가용 시각 불일치 |

운영 중에는 요청당 읽은 레코드/타일 수와 바이트, 엔터티별 p95/p99 및 timeout, Kafka backlog, watermark 지연, late-event count, Flink checkpoint 지속시간·상태 크기, KV write latency 및 재시도 횟수, online/offline mismatch와 null 비율을 함께 본다. 단순히 Flink job 상태가 RUNNING인 것만으로는 피처 정상 제공을 확인할 수 없다.

초기 실험에서는 동일한 합성 이벤트를 두 조회 방식으로 처리하고, 응답 시간과 정합성을 함께 비교한다. 정상·고빈도 엔터티를 섞고 고빈도 키의 단일 파티션 쏠림까지 확인한다. 타일은 조회 비용을 줄이지만 키별 쓰기 연산의 집중을 자동으로 제거하지는 않는다.

## 10. 복습 및 실험

1. AVG 상태는 왜 (sum, count)로 보존해야 할까? DISTINCT COUNT를 단순 덧셈으로 처리하면 무엇이 잘못될까?
2. 5분 타일과 15분 rolling window에서 10:17 요청의 경계를 정확히 계산하려면 무엇이 필요할까?
3. Flink 체크포인트 복구 후 오래된 비동기 KV 쓰기가 새 상태를 덮어쓰는 상황을 어떻게 방지할까?
4. 스냅샷 B가 03:00에 게시되었다면 01:30의 학습 데이터 조인은 어떤 시각을 기준으로 해야 할까?

**심화 실험:** 동일한 합성 이벤트로 raw scan과 1분·5분·15분 부분 집계를 구현한다. 원시 기준값과 타일 결과를 정렬 경계 및 임의 경계에서 비교하고, 중복 입력 및 지각 이벤트를 주입한다. 처리량과 p99를 측정하되 실제 요청 결과의 일치율을 별도로 기록한다. 상태와 쓰기 비용을 추가한 뒤 타일 크기를 결정한다.

## 참고 자료

- [Stripe, Shepherd: How Stripe adapted Chronon to scale ML feature development](https://stripe.dev/blog/shepherd-how-stripe-adapted-chronon-to-scale-ml-feature-development) — 2024-04-15, 사례 원문.
- [Feature Store Summit 2024, Shepherd 발표](https://www.featurestore.org/feature-store-summit-2024) — 발표 프로그램과 자료.
- [Chronon, The Tiled Architecture](https://docs.chronon.ai/Tiled_Architecture.html) — 타일 설계 및 보고된 개선 수치.
- [Chronon on Flink](https://docs.chronon.ai/setup/Flink.html), [FlinkJob.scala](https://github.com/airbnb/chronon/blob/main/flink/src/main/scala/ai/chronon/flink/FlinkJob.scala) — 공개 구현과 연산자.
- [Control Plane](https://docs.chronon.ai/setup/Overview.html), [Deployment](https://docs.chronon.ai/test_deploy_serve/Deploy.html), [Online Offline Consistency](https://docs.chronon.ai/test_deploy_serve/Online_Offline_Consistency.html) — 배포·정합성.
- 관련 학습: [FeatInsight]({{ '/notes/featinsight-realtime-feature-platform/' | relative_url }}), [Airbnb Chronon 실시간 추천]({{ '/notes/airbnb-chronon-realtime-recommender/' | relative_url }}). 동일한 플랫폼이라도 추천의 임베딩 갱신과 FDS 시간 집계의 계산·저장 특성이 다르다.

공식 문서와 공개 코드 확인일: 2026-12-31. 제품 구성 및 공개 구현은 확인 이후 변경될 수 있다.
