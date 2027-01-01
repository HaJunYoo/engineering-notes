---
title: "Airbnb Chronon: 배치 추천 임베딩을 실시간 피처로 전환한 방법"
description: "Push Mode와 NRT Model Transform으로 추천 임베딩을 갱신하는 구조, 지연시간 분해, 정합성·재처리·운영 설계의 함의를 살펴본다."
tags: [Feature Store, Chronon, 추천 시스템, 스트리밍, 데이터 엔지니어링]
track: feature-store
study_order: 30
level: "중급"
study_minutes: 14
short_title: "Airbnb: 추천 임베딩의 실시간 갱신"
quick_example: "추천 응답은 5ms 만에 돌아오지만 임베딩은 전날에 계산됐다. 빠른 조회가 곧 최신 피처를 뜻하는 것은 아니다. 이벤트가 들어왔을 때 갱신하는 경로를 따로 설계한다."
takeaways:
  - "조회 지연과 이벤트 반영 지연은 별도 지표다."
  - "Push Mode로 갱신 필요성을 전달하고 NRT Model Transform으로 인코더 계산 결과를 저장한다."
  - "순서 역전·재처리·버전을 고려해 오래된 결과가 최신 결과를 덮지 않게 한다."
reading_route: "1–2절(문제) → 3–5절(갱신 구조) → 6–8절(정합성과 적용)"
glossary:
  - term: "Embedding"
    definition: "모델이 사용자나 아이템 등의 특성을 수치 벡터로 표현한 값."
  - term: "Freshness"
    definition: "원천 이벤트 발생부터 갱신된 피처를 조회할 수 있기까지의 지연."
  - term: "Push Mode"
    definition: "변경을 갱신 처리 경로에 전달하는 방식."
  - term: "NRT"
    definition: "Near-real-time. 절대 지연이 0이라는 뜻은 아니며 목표를 정의해야 한다."
---

## 1. 실시간 조회와 실시간 갱신은 같은 말이 아니다

사용자에게 즉시 응답하는 추천 시스템이라도, 사용자의 행동을 요약한 임베딩이 전날 밤에 생성되었다면 실제로는 오래된 피처를 사용한다. 온라인 조회 속도와 피처가 최신 상태로 계산되는 속도는 서로 다른 문제다.

Airbnb의 [2026년 9월 23일 기술 블로그](https://airbnb.tech/ai-ml/the-guest-journey-updated-in-real-time-extending-airbnbs-sequence-recommender-with-chronon/)는 Transformer 기반 사용자 행동 시퀀스 인코더를 하루 단위 배치에서 이벤트에 반응하는 갱신 구조로 바꾼 사례를 소개한다.

주요 변경점은 오픈소스 피처 플랫폼 Chronon에 추가된 Push Mode와 Near-real-time(NRT) Model Transform이다.

<figure class="note-figure">
  <img src="{{ '/assets/diagrams/chronon-nrt-embedding-flow.svg' | relative_url }}" alt="배치 장기 이력과 신규 이벤트가 사용자 시퀀스로 합쳐지고, 갱신 알림을 받아 인코더가 임베딩을 생성하며 온라인 스토어에 저장한 뒤 랭킹 요청이 읽는다." width="480" height="491" loading="eager" decoding="async">
  <figcaption>그림 1. 원문의 설명을 바탕으로 직접 구성한 개념도. 이벤트 갱신은 요청과 별개이며, 랭킹 시에는 저장된 임베딩을 조회한다. 기존 배치 계산과 백필 경로는 아래에서 별도로 설명한다.</figcaption>
</figure>

## 2. 기존 구조: 두 단계 모델

추천 모델의 입력은 현재 검색어, 후보 아이템, 사용자 행동 이력 등으로 구성될 수 있다. 긴 행동 시퀀스를 매 요청마다 Transformer가 인코딩하면 비용과 지연이 커질 수 있다. Airbnb는 인코딩과 랭킹을 분리했다.

1. 배치 시퀀스 인코더가 장기간 사용자 행동을 요약하여 임베딩 벡터를 만든다.
2. 임베딩은 저지연 온라인 저장소에 적재된다.
3. 검색 요청 시 랭킹 모델이 저장된 임베딩과 현재 요청 정보를 사용해 후보의 점수를 계산한다.

이 구조는 응답 경로에서 비싼 인코더 연산을 제거한다는 장점이 있지만, 사용자가 새 상품을 클릭하거나 검색해도 다음 갱신 전에는 임베딩에 반영되지 않는다.

### 2.1 지연시간을 세 가지로 분해하기

다음 수치는 설명을 위한 가정이다.

| 지표 | 시작 | 종료 | 예시 |
| --- | --- | --- | --- |
| Serving latency | 피처 조회 요청 | 응답 반환 | 5ms |
| Freshness lag | 원천 이벤트 발생 | 해당 이벤트를 반영한 값 조회 가능 | 30초 |
| Model transform latency | 인코더 호출 | 임베딩 계산 완료 | 150ms |

5ms 만에 응답했다고 해서 방금 발생한 이벤트가 피처에 반영된 것은 아니다. Freshness에는 수집, 변환, 대기열, 추론, 저장, 복제까지 포함될 수 있다. 랭킹 품질과 플랫폼 비용을 판단하려면 각각을 따로 측정해야 한다.

## 3. Chronon은 무엇을 추상화하는가?

[Chronon 공식 문서](https://chronon.ai/)와 [공개 소스](https://github.com/airbnb/chronon)는 원천 데이터의 변환 정의로부터 학습 데이터 생성, 배치 및 실시간 계산, 저지연 조회를 지원하는 플랫폼을 설명한다. 원천이 스트림인지 테이블인지, 언제 갱신하는지와 어떤 윈도우 집계를 사용하는지를 정의한다.

대표 개념은 아래와 같다.

- Source: 이벤트나 배치 데이터 및 시간 컬럼을 정의.
- GroupBy: 엔티티별 시간 윈도우 기반 집계를 정의.
- Join: 여러 GroupBy 결과를 결합하여 요청 또는 학습 데이터에 필요한 피처를 구성.
- Serving: 온라인 저장소에 준비된 피처를 저지연으로 제공.

[Airbnb의 2023년 선언적 프레임워크 글](https://airbnb.tech/data/chronon-a-declarative-feature-engineering-framework/)은 동일 계산 정의를 온라인·오프라인에 사용하는 이유를, [2024년 공개 플랫폼 글](https://airbnb.tech/data/chronon-airbnbs-ml-feature-platform-is-now-open-source/)은 backfill과 실제 조회 로그를 비교하는 관측 방식을 설명한다.

즉 Chronon의 관심사는 단순한 조회 API를 넘어 반복 가능한 계산 그래프와 정확한 시점의 피처 생성이다. 2026년 사례에서는 이 계산 그래프에 후속 모델 추론을 연결했다.

## 4. Push Mode: 갱신이 필요한 순간을 알린다

일정 주기로 피처 값을 조회하는 polling 방식은 변경이 없는 사용자까지 반복적으로 확인하게 될 수 있다. 반면 Push Mode는 스트리밍 작업이 새 피처 값을 커밋하면 후속 작업에 갱신 사실을 전달한다.

여기서 중요한 것은 알림이 원천 이벤트 직후가 아니라 **피처 값이 갱신된 뒤** 발생한다는 점이다. 후속 인코더가 참조할 시퀀스가 준비되어 있어야 한다. 원문은 이를 downstream polling을 이벤트 중심 트리거로 바꾼다고 설명한다. 이벤트 전달 보장, 알림의 키 스키마, 커밋과 알림 사이 원자성 구현은 해당 기술 블로그에서 상세히 공개하지 않았으므로 별도로 검증해야 한다.

일반화된 설계 질문은 다음과 같다.

- 저장 성공 이후 알림 전 프로세스가 죽으면 어떻게 다시 감지하는가?
- 같은 피처 갱신 알림이 두 번 도착해도 모델 호출과 저장이 안전한가?
- 사용자별 많은 이벤트가 몰릴 때 매 이벤트마다 인코더를 호출할 것인가, 잠깐 모아서 호출할 것인가?

업데이트를 합치면 추론 비용은 줄지만 최신성 목표는 악화된다. 알림과 실행은 별도 지표로 관측하고, 누락된 알림을 찾는 reconciliation 경로를 가질 수 있다. 이들은 원문 시스템 내부를 추정한 것이 아니라 유사한 파이프라인에 대한 설계 고려 사항이다.

## 5. NRT Model Transform: 모델 추론을 피처 생산 경로에 넣는다

추천에서 사용자 시퀀스를 임베딩으로 바꾸는 것은 단순한 SQL 집계와 달리 모델 실행이 필요하다. Airbnb는 별도 배치 전용 인코더를 새로 만들지 않고 배치에서 사용하던 모델을 스트리밍 흐름에서 호출해 그 출력을 피처로 저장했다.

### 5.1 이벤트부터 조회 가능까지

1. 클릭·검색 등 활동을 이벤트 스트림에서 수신한다.
2. 최신 행동과 기존 장기 행동을 결합하여 사용자 시퀀스를 만든다.
3. 시퀀스 피처 갱신 완료 알림으로 인코더 작업을 시작한다.
4. 배포된 인코더에서 새 벡터를 생성한다.
5. 새 임베딩을 저지연 저장소에 기록한다.
6. 이후 랭킹 요청은 저장된 벡터를 읽어 사용한다.

기존 배치 인코더 및 학습용 backfill 경로는 여전히 필요하다. 스트림만으로 모든 과거 이력을 다시 계산하는 것은 비효율적일 수 있고, 모델 재학습·버전 변경 이후에는 새 임베딩으로 전체 사용자 범위를 재생성해야 할 수도 있다.

### 5.2 순서가 바뀌는 경우

한 사용자의 시퀀스 버전 12와 13을 거의 동시에 처리한다고 가정하자.

| 시각 | 작업 | 저장 결과(부주의한 경우) |
| --- | --- | --- |
| 10:00:01 | 버전 12 추론 시작 | 미변경 |
| 10:00:02 | 버전 13 추론 시작 | 미변경 |
| 10:00:03 | 버전 13 추론 완료 | 임베딩 13 |
| 10:00:05 | 버전 12 추론 완료 | 임베딩 12로 되돌아감 |

단순 last-write-wins는 입력의 생성 순서가 아니라 완료 순서에 의해 최신값을 잃을 수 있다. 예를 들어 저장 시 모델 버전과 시퀀스 revision을 검사하여 같은 모델 버전 내에서 더 높은 revision만 반영하는 조건부 갱신을 사용할 수 있다. 이를 구현 가능한 형태로 표현한 의사코드다.

```python
# 설명용 의사코드: 실제 Chronon API가 아님
def transform(change):
    record = get_sequence(change.entity_id, change.sequence_revision)
    vector = encoder.predict(record.payload)
    store.put_if_newer(
        key=(record.entity_id, encoder.version),
        revision=record.revision,
        value=vector,
        feature_event_time=record.max_event_time,
    )
```

입력 시퀀스를 어떤 시점에 읽었는지, 모델 버전, 실제 기록에 사용한 revision이 일치해야 한다. 재시도할 때 멱등 키를 구성하고, 버전 12가 아니라 13의 내용을 읽은 경우에는 13의 revision을 함께 기록해야 한다. 이 예제는 실제 Airbnb 내부 API가 아니라 설계 원칙의 예시다.

## 6. 기존 배치와 변경 후 결과 비교

Airbnb가 2026-09-23 글의 Results 섹션에서 공개한 결과다.

| 지표 | 개선 전 | 개선 후 |
| --- | --- | --- |
| 행동 반영 지연 | 약 2일 (일 배치 및 처리 지연 포함) | 대체로 1분 미만, 흔히 10~30초 |
| 오프라인 NDCG | 일 배치 기준선 | +1.67% |
| 온라인 A/B 실험 | 기준선 | 취소되지 않은 예약 약 1/3% 증가 |

NDCG(Normalized Discounted Cumulative Gain)는 추천 결과에 포함된 관련 아이템이 얼마나 높은 순위에 배치되는지 평가하는 지표다. 위 수치는 Airbnb의 해당 실험에서 관측된 결과다. 데이터셋 세부 분포, 실험 기간, 지연시간 퍼센타일 조건을 원문에서 모두 확인할 수는 없으므로 다른 추천 시스템에서도 같은 성능 향상을 기대하면 안 된다.

이 사례가 보여주는 것은 **피처 신선도의 개선이 모델 구조를 바꾸지 않아도 추천 품질에 영향**을 줄 수 있다는 것이다. 반대로 어떤 피처의 freshness를 줄이는 데 비용을 투자할지는 실험으로 결정해야 한다.

## 7. 추천 시스템과 FDS의 공통 설계로 확장하기

이벤트 기반 후속 계산은 임베딩에 한정되지 않는다. 일반적인 공통 피처 플랫폼에서는 아래와 같이 역할을 나눌 수 있다. 내부 운영 시스템을 서술하는 것이 아니라 독립적인 참조 아키텍처 제안이다.

| 특성 | 추천 | 이상거래 탐지 |
| --- | --- | --- |
| 피처 예시 | 최근 조회 이력, 관심 벡터 | 최근 거래 횟수, 금액 집계, 계정 위험 신호 |
| 갱신 | 행동 이벤트 → 시퀀스 → 인코더 | 이벤트 → 상태 집계 → 위험 피처 |
| 조회 | 랭킹 시 벡터와 실시간 요청을 결합 | 거래 판단 시 집계값과 현재 요청을 결합 |
| 장애 대응 | 정책에 따라 기존 값으로 제한적 대체 | 결측/기한 경과 상태를 노출하고 승인된 정책으로 판단 |
| 관측 | 추천 품질, 임베딩 지연, 호출 비용 | 피처 지연, 오탐·미탐, 누락 및 추론 증적 |

두 서비스가 동일 피처 정의·계보·버전 관리 틀을 사용할 수 있더라도, 실행 계획·트래픽 격리·fallback 정책은 다를 수 있다. 특히 FDS에서 위험 판단 자체는 모델·정책 소유자의 책임이다. 피처 플랫폼은 정확한 값과 시각, 품질 및 가용 상태를 제공하는 역할을 담당한다.

### 7.1 운영 목표와 증적의 구분

- P95/P99 응답 지연과 이벤트부터 온라인 반영까지의 freshness lag.
- Push 대기열의 oldest age, 트리거 누락·중복, 모델 호출 오류와 재시도 횟수.
- 입력 revision 대비 출력 revision 지연 및 모델 버전 불일치율.
- 온라인/오프라인 동일 샘플에서의 벡터 거리 및 값 차이, 결측률.
- 피처가 실제 제공된 시각과 당시 값 또는 버전/검증 가능한 참조를 기록하여 모델 의사결정의 사후 검증 가능성을 확보.

Point-in-time join은 과거 요청 시각에 맞는 데이터만 쓰도록 돕는다. 실제 조회 경로의 실패, replica lag, fallback까지 자동으로 재현한다는 뜻은 아니다. 이를 위해 모델에 제공된 응답의 증적은 별도로 설계한다.

## 8. 복습 및 실험

1. 캐시 조회 시간이 5ms라도 모델이 1일 전 임베딩을 사용할 수 있는 이유는 무엇인가?
2. Push Mode가 알림을 전달하기 전에 피처를 커밋해야 하는 이유는 무엇인가?
3. 동일 사용자에 대한 모델 transform이 여러 번 실행될 때 순서 역전을 어떻게 막을 것인가?
4. 합성 이벤트 1만 개를 생성하고 이벤트당 인코더 호출과 5초 단위 사용자별 coalescing을 비교해 보자. 요청 지연, freshness 분포, 호출량 및 실패 시 재처리 횟수를 측정하자.
5. 버전 변경 전후 임베딩을 병렬 적재하여 두 모델이 각각 필요한 버전만 읽도록 하는 테스트를 설계해 보자.

## 참고 자료

- [Airbnb Engineering, The guest journey, updated in real time: extending Airbnb’s sequence recommender with Chronon (2026-09-23)](https://airbnb.tech/ai-ml/the-guest-journey-updated-in-real-time-extending-airbnbs-sequence-recommender-with-chronon/)
- [Chronon: 선언적 feature engineering 프레임워크 (2023)](https://airbnb.tech/data/chronon-a-declarative-feature-engineering-framework/)
- [Chronon 공개 플랫폼 (2024-04-08)](https://airbnb.tech/data/chronon-airbnbs-ml-feature-platform-is-now-open-source/)
- [Chronon 공식 문서](https://chronon.ai/contents.html)
- [Chronon 공개 소스](https://github.com/airbnb/chronon)

관련 글: [FeatInsight: 추천과 FDS를 위한 실시간 피처 플랫폼]({{ '/notes/featinsight-realtime-feature-platform/' | relative_url }}).
