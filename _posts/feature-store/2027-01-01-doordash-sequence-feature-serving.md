---
title: "DoorDash 추천 Transformer: 행동 시퀀스를 피처로 서빙하려면 무엇이 달라질까?"
description: "공개 추천 랭킹 사례와 Pinterest TransAct, Flink의 구현을 바탕으로 순서형 피처의 계약, 가용 시각, 길이 제한, 상태 관리, 재현성 및 서빙 비용을 설계한다."
tags: [Feature Store, 추천 시스템, Transformer, Flink, FDS, 데이터 엔지니어링]
track: feature-store
study_order: 50
level: "심화"
study_minutes: 22
short_title: "DoorDash: 행동 시퀀스 피처 서빙"
quick_example: "조회 2회와 저장 2회가 같은 두 사용자라도 행동 순서가 다르면 의도가 달라질 수 있다. 개수뿐 아니라 이벤트의 순서와 시각을 보존한 배열을 모델에 제공한다."
takeaways:
  - "행동 시퀀스는 길이·순서·중복·가용 시각까지 계약으로 관리한다."
  - "늦게 도착한 이벤트는 이후 피처에 반영하되 과거 요청 시점의 입력을 바꾸지 않는다."
  - "이력은 엔티티 단위로 읽고 길이·응답 바이트·모델 패딩 비용을 함께 측정한다."
reading_route: "1–4절(왜 필요한가·계약·가용 시각) → 5–7절(상태·저장·모델 경계) → 8–10절(운영·실험)"
glossary:
  - term: "Sequence feature"
    definition: "시간 순서가 보존된 복수 이벤트의 배열."
  - term: "Visible time"
    definition: "해당 이벤트를 반영한 피처 리비전이 조회 가능해진 시각."
  - term: "Padding / Mask"
    definition: "짧은 입력을 채우는 값 / 유효한 입력과 채운 값을 구분하는 표시."
  - term: "Ranking"
    definition: "후보 아이템에 점수를 매겨 순서를 결정하는 단계."
---

## 1. 집계 피처만으로는 무엇을 놓칠까?

**추천 랭킹을 위한 피처 플랫폼은 정수나 실수뿐 아니라, 시간 순서가 보존된 이벤트 배열도 일급 피처 타입으로 다룰 필요가 있다.** 그 배열의 길이, 정렬, 중복, 시각 경계, 가용성, 패딩 규칙까지 정의해야 학습과 온라인 추론에 같은 입력을 만들 수 있다.

최근 30일 동안 상품 A를 두 번 보고 B를 두 번 저장한 사용자를 생각해 보자. 다음 두 행동 이력은 집계 결과가 같지만 같은 사용자 의도를 나타낸다고 보장할 수 없다.

| 집합 집계 | 사용자 X | 사용자 Y |
|---|---|---|
| 조회 수 | 2 | 2 |
| 저장 수 | 2 | 2 |
| 시간 순서 | 조회 → 조회 → 저장 → 저장 | 저장 → 조회 → 저장 → 조회 |

시간을 무시하는 COUNT와 평균 pooling은 이러한 차이를 직접 표현하지 못한다. 시퀀스 인코더는 각 이벤트의 종류, 대상, 발생 시각, 이전 행동과의 관계를 함께 입력받으므로 차이를 학습할 여지가 생긴다. 단, Transformer를 연결한다고 순서와 시간의 의미가 자동으로 생기는 것은 아니다. 모델에 적합한 순서·시간 표현 및 학습 목표가 필요하다.

이 글에서는 DoorDash의 공개 운영 사례를 출발점으로 삼고, 시퀀스를 실제 피처 스토어에서 안정적으로 관리하기 위한 별도의 설계를 제안한다. 아래 설계와 합성 예시는 DoorDash 내부 구현에 대한 설명이 아니다.

## 2. DoorDash는 기존 랭커를 어떻게 확장했나?

[DoorDash의 2026-11-11 기술 글](https://careersatdoordash.com/blog/homepage-store-ranking-transformer/)에 따르면 첫 Transformer 랭커는 2025년 중반 운영에 들어갔다. 홈페이지에서 후보 가게를 가져오는 retrieval, 가게별 점수를 예측하는 ranker, 페이지 구성 요소를 조정하는 후속 처리로 역할을 나눴다.

기존 멀티태스크 DNN의 공유 전문가(MMoE)와 교차 피처(DCN)는 유지하고, 행동 이력을 인코딩하는 Transformer branch를 추가했다. 클릭 이력은 온라인 조회 비용을 고려해 500건으로 제한했고 상대적으로 짧은 conversion 이력은 제한하지 않았다. 기존 집계 피처도 함께 활용했다.

같은 글의 *Adapting the architecture to serving constraints* 및 *Impact*에서 보고한 수치:

| 항목 | 발표 결과 |
|---|---|
| 모델 규모 | 약 1.6억 → 약 1천만 파라미터 (ID 해싱 및 임베딩 테이블 공유 적용) |
| 오프라인 AUC | 이전 랭커 대비 상대 1.15% 상승 |
| 온라인 실험 | 약 3주간 전 세계 A/B, 주문율과 새로운 가게 경험 지표의 긍정적 변화 |

이 수치는 DoorDash가 공개한 결과다. 1.15%는 AUC의 절대 1.15%p 상승을 뜻하지 않으며, 온라인 주문율의 정확한 상승량, p95/p99 조회 지연, 실험의 하드웨어와 서빙 저장소 구현은 공개 글에서 확인되지 않는다. 따라서 500을 범용 성능 최적값으로 사용해서는 안 된다.

데이터 플랫폼이 해결해야 할 범위와 모델의 역할을 분리해 보면 다음과 같다.

<figure class="note-figure">
  <img src="{{ '/assets/diagrams/sequence-feature-serving.svg' | relative_url }}" width="480" height="630" style="max-width:100%;height:auto;" loading="eager" decoding="async" alt="이벤트 로그에서 스트림 처리로 유입된 데이터가 오프라인 이력과 온라인 스냅샷으로 분기된다. 같은 버전의 정의를 학습 생성기와 서빙 게이트웨이에서 사용하고 사용자 이력을 요청마다 한 번 조회해 후보 및 컨텍스트와 결합한다.">
  <figcaption>그림 1. 설명용으로 설계한 시퀀스 피처 데이터 경로. 피처 스토어는 검증된 이력 및 그 시간 계약을 제공하고 모델은 후보·컨텍스트와 조합한다. DoorDash 원문 도판이 아니다.</figcaption>
</figure>

## 3. 시퀀스 피처를 정의하는 계약

스칼라 피처의 타입이 UInt64나 Float32라면, 시퀀스는 구조체 배열이다. API 입장에서 단순히 JSON blob을 받아 쌓는 것만으로는 충분하지 않다.

| 계약 항목 | 예시 값 |
|---|---|
| entity key | user_id |
| event identity | event_id (불변) |
| event time | 행동이 발생한 UTC 시각 |
| visible time | 해당 피처 리비전 조회 가능 시각 |
| ordering | event_time ASC, event_id ASC |
| lookback | 최근 7일, 별도로 개수 제한 |
| max events | 최신 100건 |
| encoding | action enum + item_id + timestamp |
| mask / padding | 오른쪽 패딩, 유효 길이와 구분 |
| missing policy | 신규 사용자 빈 배열, timeout 별도 |
| feature version | v1 |

이 정렬은 마지막 원소가 가장 최근이라는 계약이다. 반대로 최근부터 정렬하는 모델이라면 반대 방향을 명시해야 한다. 같은 timestamp라면 stable tie-breaker가 필요하다. event ID로 정렬하면 반복 실행의 결정성은 확보할 수 있지만 실제 동시 이벤트의 인과적 순서를 증명하지는 않는다. 업무상 순서가 중요하다면 소스 sequence number까지 사용해야 한다.

예시: 선언형 Registry에 아래와 같은 표준 정의를 두고, 데이터 파이프라인과 서빙 API가 이를 검증하게 할 수 있다. 특정 오픈소스의 실제 YAML 문법이 아니라 **제안 스키마**다.

```yaml
name: recent_interactions
version: 1
entity: user_id
source: interaction_events
schema:
  type: sequence
  element:
    event_id: string
    item_id: int64
    action: enum
    occurred_at: timestamp_utc
time:
  event_field: occurred_at
  visibility_field: visible_at
  lookback: 7d
  event_upper_bound: exclusive
order: [occurred_at ASC, event_id ASC]
deduplicate_by: event_id
limits:
  max_elements: 100
  max_encoded_bytes: 8192
  overflow: drop_oldest
output:
  shape: variable_length
  include: [valid_length, revision, cutoff, status, truncated]
```

여기서 100, 8192는 설계를 설명하기 위한 가정이다. 실제 상한은 모델의 입력 shape, 인코딩, 네트워크, 피처 서버와 모델의 지연 예산을 검증해 정한다. 특히 max bytes 초과 시 오래된 이벤트부터 버릴 것인지, 개별 이벤트가 너무 크면 오류 처리할 것인지까지 합의가 필요하다. 마스킹과 정규화는 버전이 맞는 모델 어댑터에서 수행할 수 있지만, 오프라인 경로 역시 같은 어댑터를 사용하도록 한다.

## 4. 이벤트 시간과 정말 조회 가능했던 시간

PIT(Point-in-Time) 조인은 미래 데이터가 학습 예시에 들어가지 않도록 한다. 그러나 수집이 늦은 이벤트가 있다면 발생 시간만으로 조건을 만들었을 때 실제 서빙 입력과 다를 수 있다.

다음은 합성 데이터다. 시각 단위는 설명용 정수이고, U1의 b는 늦게 수집된 이벤트다.

| 사용자 | ID | 행동 | 발생 | 조회 가능 |
|---|---|---|---:|---:|
| U1 | a | view | 1 | 1 |
| U1 | b | save | 2 | 6 |
| U1 | c | view | 3 | 3 |
| U1 | d | save | 3 | 4 |
| U2 | e | save | 1 | 1 |
| U2 | f | view | 2 | 2 |
| U2 | g | view | 3 | 3 |
| U2 | h | save | 3 | 4 |

요청 시각 t=5에서 K=3인 시퀀스를 생성할 때 먼저 event_time < t, visible_time ≤ t를 적용하고, 정렬 후 최신 K개를 선택한다. 결과는 U1=[a,c,d], U2=[f,g,h]다. t=7에서 K=4라면 U1=[a,b,c,d], U2=[e,f,g,h]가 된다.

<figure class="note-figure">
  <img src="{{ '/assets/diagrams/sequence-feature-visibility.svg' | relative_url }}" width="480" height="350" style="max-width:100%;height:auto;" loading="eager" decoding="async" alt="b 이벤트 발생 시각은 2지만 조회 가능 시각은 6이다. 5 시점 요청에는 a c d만 포함되며 7 시점에는 b가 발생 순서에 맞게 포함된다.">
  <figcaption>그림 2. U1의 합성 예시. 늦은 b는 다음 요청의 순서를 바꿀 수 있지만 이전 요청의 피처에 소급해 들어가면 안 된다. c와 d는 같은 발생 시각에서 event ID로 정렬한다.</figcaption>
</figure>

다음 Python은 재현 가능한 최소 예시다. 정정 이벤트와 삭제가 없는 불변 입력을 가정한다. 같은 ID의 레코드가 충돌하면 별도 검증이 필요하다.

```python
u1 = [
    ("a", "view", 1, 1),
    ("b", "save", 2, 6),
    ("c", "view", 3, 3),
    ("d", "save", 3, 4),
]
u2 = [
    ("e", "save", 1, 1),
    ("f", "view", 2, 2),
    ("g", "view", 3, 3),
    ("h", "save", 3, 4),
]

def as_of(events, request_time, k):
    if k <= 0:
        raise ValueError("k must be positive")
    eligible = {
        e[0]: e for e in events
        if e[2] < request_time and e[3] <= request_time
    }
    ordered = sorted(eligible.values(), key=lambda e: (e[2], e[0]))
    return [e[0] for e in ordered[-k:]]

assert as_of(u1, 5, 3) == ["a", "c", "d"]
assert as_of(u2, 5, 3) == ["f", "g", "h"]
assert as_of(u1, 7, 4) == ["a", "b", "c", "d"]
assert as_of(u2, 7, 4) == ["e", "f", "g", "h"]
```

합성 fixture의 기대 결과는 동일 로직의 JS 실행으로 확인했다(모델 성능·실제 인프라 측정은 아니다).

주의할 점은 visible_at의 정의다. Kafka 도착 시각과 온라인 KV에 리비전이 읽힐 수 있게 된 시각은 다를 수 있다. 온라인 저장소가 snapshot 전체를 원자적으로 교체한다면 개별 이벤트의 visible_at을 추정하기보다 snapshot commit 이력을 별도로 보존하는 편이 정확하다.

CDN/캐시, 지역별 복제, 실패 시 fallback이 있다면 그 가용 시간만으로도 '실제로 반환된 값'을 완전히 증명할 수 없다. 실제 요청의 feature version, snapshot revision 및 fallback 상태를 함께 기록한다.

## 5. Flink 기반 최신 K개 유지 설계

[Apache Flink 2.1 문서](https://nightlies.apache.org/flink/flink-docs-release-2.1/docs/dev/datastream/fault-tolerance/state/)의 keyed state와 [Process Function](https://nightlies.apache.org/flink/flink-docs-release-2.1/docs/dev/datastream/operators/process_function/)은 엔티티별 상태와 타이머를 구성할 수 있는 수단이다.

실제 [KeyedProcessOperator 구현](https://github.com/apache/flink/blob/release-2.1/flink-runtime/src/main/java/org/apache/flink/streaming/api/operators/KeyedProcessOperator.java)의 processElement, onEventTime, onProcessingTime 경로는 사용자 함수 호출과 타이머의 time domain을 구분한다.

다만 이 연산자는 시퀀스 정렬이나 이벤트 ID 중복 제거를 자동으로 구현하지 않는다.

한 가지 가능한 처리 순서는 다음과 같다.

1. 이벤트 스키마와 허용 범위를 검증한다. 미래로 크게 튄 시간은 별도 처리한다.
2. entity key로 repartition하고 불변 event_id를 중복 제거한다.
3. 키별 상태에 (event_time, event_id)로 삽입한다. 순차 append만 하면 늦은 이벤트의 위치가 틀릴 수 있다.
4. lookback과 K 제한을 적용하고, 늦은 이벤트를 새 revision에 반영하거나 정책에 따라 제외한다.
5. checkpoint와 일치하는 sink 정책, 또는 durable source offset 및 fencing을 이용해 재시작 후 이전 snapshot으로 돌아가지 않게 한다.
6. 온라인 snapshot이 발행되면 그 revision 및 해당 시각을 기록하고 offline 이력에도 연결한다.

MapState의 iterator를 정렬된 자료구조처럼 가정하면 안 된다. 낮은 K라면 snapshot 배열을 읽고 정렬·교체해 단순하게 시작할 수 있다. 더 큰 K와 높은 쓰기 부하에서는 별도 ordered index, heap 또는 bucket별 정리 등 구조를 검토할 수 있다. 이벤트 하나당 100개 배열을 재기록할지 delta를 기록할지도 측정해 결정한다.

최신 K개 state만 보유하면 삭제/정정으로 상위 K에서 하나를 빼야 할 때 이미 제거된 (K+1)번째 이벤트를 바로 복원할 수 없다는 문제가 있다. 정정을 지원한다면 후보 buffer를 더 보유하거나 원시 이력으로 키별 재계산 경로를 제공해야 한다.

Watermark는 event-time 진행과 타이머의 기준이지, 모든 늦은 이벤트가 더는 오지 않는다는 물리적 보장이나 online visibility timestamp가 아니다. state 만료도 명시적인 lookback 기준과 구분한다. 활동이 없는 사용자에게 시간 경과만으로 이벤트가 만료되어야 하는 경우에는 서빙 시 필터 및 timer 정리를 함께 고려한다.

## 6. 온라인 저장소: 배열 한 번에 조회할까, 이벤트로 나눠 조회할까?

| 설계 | 장점 | 검증할 비용 |
|---|---|---|
| 엔티티별 snapshot | 조회 1회, 읽기 일관성 용이 | 매 갱신 전체 쓰기, 큰 value |
| 이벤트별 row / sorted index | 부분 갱신 | range 조회·정렬, 일관된 스냅샷 |
| 배치 tail + 실시간 head | 긴 이력 비용 완화 | 경계 중복·누락, 리비전 정합성 |
| 미리 계산한 임베딩 | 적은 조회 바이트 | 모델 버전 결합, 새 이벤트 갱신 |

어떤 저장소가 최선인지는 Access Pattern으로 결정한다. 예를 들어 사용자가 A, B, C 후보를 동시에 평가한다면 같은 사용자 이력을 각 후보마다 세 번 읽는 것은 피할 수 있다. 게이트웨이가 엔티티 단위로 중복 조회를 제거하고 후보의 속성만 별도로 multi-get하여 전달한다. 모델 내부에서 후보별 attention을 계산하더라도 이력의 네트워크 조회까지 후보마다 반복할 필요는 없다.

100개 이벤트가 각각 32바이트로 직렬화된다는 가정에서 raw history는 3.2KB, 500개는 16KB다. 인코딩과 응답 메타데이터, 압축, 복제 비용은 제외한 값이다. 5천 요청/s에 캐시를 전혀 쓰지 않고 매번 읽으면 각각 약 16MB/s, 80MB/s다(십진 단위). 후보 100개마다 이력을 중복 조회하면 이 값은 다시 100배가 될 수 있다.

따라서 K뿐 아니라 요청당 unique entity count와 응답 바이트를 관리해야 한다.

모델 측 표준 full self-attention의 pair 수는 한 head당 K²이다. 길이 100에서 500으로 늘면 10,000에서 250,000으로 25배다. 이는 pair 수의 비교이며 실제 inference latency 25배라는 뜻은 아니다. 차원·구현·padding·마스킹·batching·하드웨어에 따라 실측이 달라진다.

## 7. 길이 제한과 패딩은 모델 입력 계약이다

사용자 이력의 길이가 가변이라도 모델이 고정 길이 텐서를 요구할 수 있다. 게이트웨이가 [a,c,d]와 valid_length=3을 반환하고 모델 어댑터가 필요한 경우 [a,c,d,PAD,PAD]와 attention mask를 만든다고 가정하자. 스냅샷은 variable-length로 운영하고 모델별 패딩 규칙을 어댑터에 두면 패딩만 바뀌는 모델을 위해 저장소 전체를 재기록하는 문제를 줄일 수 있다.

다만 내보내는 순서, mask polarity, left/right padding, padding token과 정상값 구분, vocabulary/embedding version, 시간 차이의 단위 및 clipping을 학습과 추론에서 동일하게 적용해야 한다. 단순히 0을 채우면 실제 값 0과 누락값을 구분하지 못할 수 있다.

참고로 [Pinterest TransAct 논문, KDD 2023 / arXiv:2306.00248v1](https://arxiv.org/html/2306.00248)은 §3.2에서 최신 100건, 시간 내림차순, 짧은 이력의 0 padding을 제시한다. §3.4.3에서는 Kafka의 행동 스트림을 Flink로 처리해 중복과 시간 차이를 정리하고 Rockstore에 materialize하는 경로를 설명한다. §3.3에서는 후보와 이력을 초기에 결합한다.

장기 관심을 나타내는 배치 임베딩과 실시간 이력의 결합도 활용한다. 이 사례의 100과 DoorDash의 500은 서로 다른 데이터·모델·인프라에서 정한 수치다.

## 8. 운영 지표를 잘게 나누기

| 지표 | 무엇을 발견하는가 |
|---|---|
| event → visible lag p95/p99 | 수집·처리·sink 지연 |
| feature fetch p95/p99 | KV·네트워크·정렬 비용 |
| inference latency p95/p99 | 입력 길이·모델의 비용 |
| encoded bytes/request | 요청 단위 전송 부담 |
| cap_hit rate / valid_length | 잘리는 사용자 및 길이 분포 |
| late/dedup/error rate | 순서·정합성 이슈 |
| timeout/fallback/stale 비율 | 실제 장애 영향 |
| offline-online match rate | 리비전과 입력 배열의 일치 여부 |

p95와 p99를 계산할 때는 같은 트래픽 조건, 기간과 모집단을 명시한다. 구간별 p99를 더해 end-to-end p99라고 하지 않는다. 한 요청 trace에서 각 구간을 기록하고 전체 지연 분포도 별도로 집계한다. 활동량 상위 사용자, 신규 사용자, 이력 잘림 사용자, 개별 피처 상태별로 구간을 나누면 평균에 가려진 문제를 찾을 수 있다.

실패 시 중요한 것은 빈 배열이 '정상적으로 이력이 없는 사용자'인지, store timeout인지, stale revision인지 구분하는 것이다. 서비스에서는 같은 빈 리스트처럼 보일 수 있지만 운영·학습·감사 목적상 의미가 다르다.

## 9. 추천과 FDS가 시퀀스 타입을 공유할 수 있는가?

공유 가능한 부분은 Registry의 버전/타입, 발생·조회 가능 시각, 정렬/중복 정책, bounded state, materialization, 관측 지표다. 공유해서는 안 되는 부분은 모델별 허용 지연과 축약·fallback 정책이다.

- 추천에서는 최근 행동 배열 조회 실패 시 검증된 집계 피처나 장기 임베딩을 사용하는 모델 경로를 정의할 수 있다. 이것이 정상 입력과 동일한 모델 품질이라는 보장은 없다.
- FDS에서는 거래 이력이 누락되어 위험 평가가 불완전한데 이를 거래 0건으로 해석하면 안 된다. 별도의 품질 상태를 위험 정책에 전달하고 정해진 보류/대체 평가 기준을 적용한다. 실제 부정 여부와 데이터 누락을 구별한다.
- 시퀀스 피처가 반드시 필요한 경우에도 velocity/count 등 명시적 집계는 설명 가능성과 운영 안전성에 도움이 된다. 배열·집계·임베딩을 모두 지원하는 것이 각 도메인이 다른 계산·서빙 요구를 충족하는 출발점이다.

재현성은 피처 정의 버전, 데이터 snapshot, materialization cutoff 및 실제 반환 revision을 요청과 연결하는 것으로 시작한다. 특히 민감한 이력 전체를 무기한 로그로 복제하는 대신 권한과 보존 기간을 정의하고 필요한 감사 포인터만 보호된 곳에 보존한다.

기존 글 [Airbnb Chronon의 실시간 임베딩]({{ '/notes/airbnb-chronon-realtime-recommender/' | relative_url }})은 임베딩 결과의 freshness가 핵심이었다.

이번 글은 모델에 입력되는 행동 배열의 의미와 비용을 다뤘다. [Chronon Deep Dive]({{ '/notes/chronon-deep-dive/' | relative_url }})에서 논의한 과거 시각 기준 조인 및 배치/스트리밍 경계와 연결되지만, 여기서는 순서가 보존되는 입력 계약이 추가된다.

## 10. 실험과 복습

**실습 1 — 늦은 이벤트와 과거 재현:** 위 fixture에 b 중복 메시지를 넣고, 처리 순서를 섞어도 결과가 정해진 규칙에 따라 같은지 검사한다. t=5에 대한 이벤트 시간만 사용한 결과와 visibility까지 적용한 결과를 비교한다. 과거 기록이 변경되지 않으면서 t=7의 조회에 b가 반영되어야 한다.

**실습 2 — 길이와 지연:** 10·100·500 길이의 합성 이벤트를 준비한다. 같은 QPS와 동시성으로 snapshot과 row 조회를 비교하고 fetch p95/p99, response bytes, sink write bytes, inference latency를 따로 측정한다. 동일 요청에서 1개/100개 후보를 평가해 중복 조회 제거 전후의 실제 RPC 수를 비교한다.

**실습 3 — 리비전 경쟁:** v10 snapshot 쓰기가 느려진 사이 v11이 완료된 뒤 v10이 도착하게 만든다. revision-aware compare-and-set으로 역행을 막고 재시작·중복 write·timeout을 추가한다. 성공 응답과 실제 조회된 revision을 대조한다.

복습 질문:

1. count와 mean pooling만 사용하면 어떤 정보가 소실되는가?
2. t=5에서 b를 미리 알고 있는 학습 데이터는 왜 잘못될 수 있나?
3. 최신 K를 먼저 잘라내고 그 다음 visibility 필터를 수행하면 어떤 문제가 생기는가?
4. K가 같은 두 모델의 feature schema가 항상 호환되는가? 정렬·mask를 설명해 보자.
5. 왜 온라인 feature fetch latency와 event-to-visible freshness를 별도로 측정해야 하는가?
6. 추천과 FDS에서 동일한 timeout fallback을 적용하면 어떤 오해가 생길 수 있는가?

## 참고 자료

- [DoorDash: Shipping a Production Transformer for Homepage Store Ranking](https://careersatdoordash.com/blog/homepage-store-ranking-transformer/), 2026-11-11. 특히 Building the foundation, Adapting the architecture to serving constraints, Impact.
- [Pinterest: TransAct, KDD 2023](https://arxiv.org/html/2306.00248), arXiv v1 2023-05-31. §3.2, §3.3, §3.4.3 및 실험 설정.
- [Apache Flink 2.1: Working with State](https://nightlies.apache.org/flink/flink-docs-release-2.1/docs/dev/datastream/fault-tolerance/state/), [Process Function](https://nightlies.apache.org/flink/flink-docs-release-2.1/docs/dev/datastream/operators/process_function/), [KeyedProcessOperator.java (release-2.1)](https://github.com/apache/flink/blob/release-2.1/flink-runtime/src/main/java/org/apache/flink/streaming/api/operators/KeyedProcessOperator.java). 공식 문서 및 소스 확인 2027-01-01.
