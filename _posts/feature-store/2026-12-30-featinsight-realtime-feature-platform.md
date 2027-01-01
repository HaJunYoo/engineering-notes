---
title: "FeatInsight: 추천과 이상거래 탐지를 위한 실시간 피처 플랫폼"
description: "OpenMLDB 기반 피처 관리 시스템의 정의·계보·배포·온라인 계산·정합성 검증을 살펴보고 공통 피처 플랫폼 설계로 연결한다."
tags: [Feature Store, OpenMLDB, 추천 시스템, FDS, 데이터 엔지니어링]
track: feature-store
study_order: 10
level: "중급"
study_minutes: 14
short_title: "FeatInsight: 피처 플랫폼이 필요한 이유"
quick_example: "최근 1시간 거래 건수를 학습 데이터와 실시간 탐지에서 동일하게 써야 한다. KV에 최신 숫자만 저장하면 과거 시점의 값, 계산식 변경, 온라인 집계 의미를 재현하기 어렵다."
takeaways:
  - "피처 플랫폼은 저장소뿐 아니라 정의·계산·검증·배포의 일관성을 관리한다."
  - "FeatInsight가 관리 기능을, OpenMLDB가 실제 피처 계산을 담당한다."
  - "학습 시점에 참인 값과 실제로 당시 조회 가능했던 값은 다를 수 있다."
reading_route: "1–3절로 전체 그림 이해 → 4–6절로 계산·정합성 → 7–8절로 적용"
glossary:
  - term: "Feature"
    definition: "모델 입력으로 쓰이는 값 또는 자료 구조."
  - term: "Feature View"
    definition: "원천 데이터와 계산식을 산출 피처 단위로 묶은 논리적 정의."
  - term: "Lineage"
    definition: "어떤 원천 및 계산 경로에서 값이 만들어졌는지 추적하는 정보."
  - term: "FDS"
    definition: "Fraud Detection System. 이상거래 탐지 시스템."
---

## 1. 왜 단순한 Key-Value Store로는 충분하지 않을까?

피처 스토어의 본질은 모델이 필요로 하는 피처를 필요한 시점에 정확하게 생성하고 전달하는 일이다. 이미 계산한 값을 Redis 같은 저장소에 넣는 것만으로는 피처 정의, 과거 학습 데이터 재현, 데이터 변경에 따른 재배포, 실시간 집계와 피처 계보(lineage)를 함께 해결할 수 없다.

특히 상품 추천과 이상거래 탐지(Fraud Detection System, FDS)처럼 서로 다른 서비스에서 피처를 재사용하려면 공통 플랫폼이 계산 의미와 제공 계약을 관리해야 한다.

[FeatInsight 논문](https://arxiv.org/html/2504.00786v1) (arXiv:2504.00786v1, 2025-04-01)은 4Paradigm의 Sage-Studio 플랫폼에서 이러한 전체 생명주기를 지원한 시스템을 소개한다. 논문은 플랫폼 시연과 운영 사례를 다룬다. 독립적으로 부하를 재현한 실험은 아니므로 보고된 처리량은 비교 사례로 읽어야 한다.

<figure class="note-figure">
  <img src="{{ '/assets/diagrams/featinsight-feature-lifecycle.svg' | relative_url }}" alt="하나의 Feature View 정의가 과거 학습용 배치 계산과 요청 기반 온라인 계산에 연결되고, 동일 입력에 대한 결과를 비교한다." width="480" height="332" loading="eager" decoding="async">
  <figcaption>그림 1. 논문의 구조를 바탕으로 재구성한 개념도. 저장소 하나를 공유한다는 의미가 아니라 계산 정의와 검증 계약을 공유한다는 뜻이다.</figcaption>
</figure>

## 2. 피처 플랫폼과 실행 엔진을 분리해서 이해하기

FeatInsight는 개발·관리 중심의 플랫폼이며, 실제 피처 계산은 OpenMLDB가 담당한다. 논문 §2에서 설명한 주요 영역을 다음과 같이 분리할 수 있다.

| 영역 | 책임 | 설계에서 확인할 질문 |
| --- | --- | --- |
| 피처 설계 | 시각적 SQL 작성, 계산식 디버깅 | 동일한 정의를 테스트하고 리뷰할 수 있는가? |
| Feature View | 계산식과 산출 컬럼을 묶고 계보 관리 | 어떤 원천과 집계 정의에서 값이 나왔는가? |
| 계산 | 오프라인/온라인 실행, 결과 비교 | 두 실행 경로의 의미가 같은가? |
| 데이터 관리 | 원천 적재, 시계열 데이터 저장·정리 | 긴 윈도우와 늦은 이벤트를 어떻게 다루는가? |

공개 저장소 [FeatInsight](https://github.com/4paradigm/FeatInsight)의 README 및 [공식 Quickstart](https://openmldb.ai/docs/en/main/app_ecosystem/feat_insight/quickstart.html)에서도 원천 데이터 등록, SQL 기반 피처 관리, 학습 샘플 생성, 온라인 서비스 배포의 사용 흐름을 확인할 수 있다.

### 2.1 Feature View와 Feature Service

Feature View는 특정 계산 결과들을 하나의 관리 단위로 묶는다. 예를 들어 결제 이벤트의 최근 1시간 거래 건수, 최근 24시간 금액 합계, 최근 7일 거래 건수는 공통 엔티티와 계산 원천을 갖는다. 반면 Feature Service는 실제 모델이 소비할 피처 집합과 배포 단위다.

가령 학습에는 여러 피처를 결합하고, 추론에서는 그 모델 버전에 맞는 값만 조회한다. 따라서 관리는 두 층으로 나누는 편이 좋다.

- 정의: 피처 이름, 자료형, 엔티티 키, 이벤트 시각, 계산식, 원천, 소유자.
- 제공: 모델에서 사용할 피처 목록, 고정한 정의 버전, 결측·기한 경과 정책, 지연시간 목표.

논문은 Feature View를 하나의 SQL 계산에 연결하고 피처와 원천·SQL의 관계를 추적한다. 이를 Git 기반 관리로 확장하는 것은 이 글의 설계 제안이며 FeatInsight가 Git 기반 배포를 제공한다는 주장은 아니다.

## 3. 온라인 계산은 단순 조회와 무엇이 다를까?

[OpenMLDB 실행 모드 공식 문서](https://openmldb.ai/docs/en/main/quickstart/concepts/modes.html)는 오프라인 계산, 온라인 미리보기, 온라인 요청 계산을 구분한다. 오프라인은 과거 데이터를 사용하여 모델 학습용 샘플을 만든다. 배포 전에는 온라인 계산에 필요한 과거 데이터를 채워야 하고, 이후 새 이벤트를 공급해야 한다.

온라인 요청 모드는 현재의 요청 행을 기존 시계열에 논리적으로 포함시켜 그 행에 대응하는 피처를 계산한다. 예를 들어 이전 거래 이력만 갖고 있는 저장소에 현재 승인 요청의 금액을 추가 입력하여 결제 패턴 피처를 계산할 수 있다. 이는 최신 결과만 저장하는 일반적인 KV lookup과는 다른 접근이다.

### 3.1 시간 윈도우 예제

아래는 일반적인 설명용 SQL이다. OpenMLDB의 실행 가능한 문법을 그대로 재현한 코드가 아니며, 동일 시각 이벤트의 처리 순서는 실제 계약에서 추가로 정의해야 한다.

```sql
-- 입력: 의사결정 요청(requests), 거래 이력(events)
SELECT r.request_id,
       COUNT(e.event_id) AS txn_count_1h,
       COALESCE(SUM(e.amount), 0) AS txn_amount_1h
FROM requests r
LEFT JOIN events e
  ON e.entity_id = r.entity_id
 AND e.event_time >= r.request_time - INTERVAL '1' HOUR
 AND e.event_time < r.request_time
 AND e.available_at <= r.request_time
GROUP BY r.request_id;
```

현재 요청을 피처에 포함할지, 승인된 이전 거래만 셀지, 승인 실패도 셀지에 따라 의미가 바뀐다. 이 쿼리는 현재 요청을 제외하고, 요청 이전에 관측 가능한 이벤트만 포함한다. 실제 모델이 현재 요청 정보를 이용하는 경우에는 별도의 request-time feature로 제공하는 편이 계약을 명확하게 만든다.

## 4. 실시간 윈도우 계산의 비용

윈도우 피처를 매 요청마다 원본 테이블 전체를 스캔해서 계산하는 것은 비효율적이다. OpenMLDB의 [실시간 엔진 자료구조 문서](https://openmldb.ai/docs/en/main/reference/arch/core_data_structure.html) 및 논문 §3.3을 참고하면, 핵심 접근은 키와 시간으로 정렬한 데이터를 빠르게 찾고, 시간 범위에 맞는 집계를 효율적으로 계산하는 것이다.

설계 시에는 집계 연산의 성질에 따라 상태를 다르게 유지해야 한다.

| 계산 | 가능한 상태 표현 | 주의점 |
| --- | --- | --- |
| SUM, COUNT | 버킷별 합과 건수 | 중복 이벤트가 반영되지 않도록 관리 |
| AVG | SUM + COUNT | 평균끼리 단순 평균하지 않는다 |
| MAX/MIN | 시간순 후보 또는 버킷별 극값 | 최대값이 윈도우 밖으로 밀려날 때 처리 |
| DISTINCT COUNT | 정확한 집합 또는 확률적 스케치 | 메모리, 오차 및 삭제 가능성 |
| LAST / TOP K | 정렬 키, 제한된 후보 | 동률 순서와 시간 범위 정의 |

예를 들어 7일 합계에 대해 매초 원본 7일치를 재조회하는 대신, 시간 구간별 합계를 저장하고 경계 구간만 별도로 계산할 수 있다. 다만 지연 도착, 수정, 삭제가 있는 경우 버킷 수정 또는 재처리 경로가 필요하다. 사전 집계는 무료가 아니라 연산 비용을 쓰기 경로·상태 유지로 이동시키는 선택이다.

## 5. 추천과 FDS 운영 사례

논문 §3.2~3.3에 나타난 사례를 이 글에서 표로 재구성했다. 모든 수치는 원문 보고치이며, 다른 시스템에 그대로 적용되는 보장값이 아니다.

| 항목 | 상품 추천 | 은행 FDS |
| --- | --- | --- |
| 핵심 문제 | 신규 피처 배포 리드타임 | 실시간 위험 판단에 필요한 계산 시간 |
| 저자 보고 | 분 단위 데이터 변경, 일 약 7.2억 주문 레코드 갱신 | 일 약 450만 거래, 역사적 거래 약 17억 건 |
| 최적화 | SQL 설계·검증·배포 자동화 | 키/시간 인덱스, 부분 집계와 효율적 메모리 표현 |
| 결과 | 배포 1시간 이내, 전체 개발~배포 5인일, 효율 60% 이상 개선 | 20ms 미만 응답, QPS 1,000 초과 |

FDS 비교에서 저자들은 기본 Spark 약 200ms, 내부 커스텀 Spark 약 50ms, FeatInsight 기반 20ms 미만을 제시한다. 다만 하드웨어·요청 분포·퍼센타일 등 비교 조건이 충분히 명시되어 있지 않다. 이 수치를 엔진 선정 기준으로 바로 사용하거나 세 시스템의 동일 조건 벤치마크라고 해석하면 안 된다. 읽을 가치가 있는 대목은 윈도우 연산을 요청마다 새로 수행하는 비용과 상태 유지의 절충이다.

## 6. 정합성: 과거의 참값과 당시 제공된 값은 다르다

피처 계산 로직을 공유해도 이벤트가 늦게 도착하거나 다른 복제본을 읽으면 결과가 달라질 수 있다.

| 시각 (설명용) | 실제 사건 |
| --- | --- |
| 09:59 | 온라인에 집계값 8이 존재 |
| 10:00 | 모델이 8을 조회 |
| 10:03 | 이벤트 시각 09:59인 늦은 데이터 반영, 값 9 |
| 10:04 | 정상 조회 결과 9 |

10:00을 기준으로 이벤트 시간만 비교해 과거 학습 데이터를 만들면 9가 나올 수 있다. 하지만 당시 모델이 본 것은 8이다. 이 차이는 동일한 SQL을 사용해도 발생한다. 이를 구분하려면 event time, 데이터 이용 가능 시각(available time), 요청 시각, 실제 모델에 제공한 피처 결과를 별도로 추적해야 한다.

FeatInsight 논문은 동일 테스트 데이터를 온라인·오프라인 엔진으로 계산하여 결과를 비교하는 검증을 소개한다. 여기서 한 단계 더 나아가, 운영에서 실제 제공된 값과 재현 값을 비교하고 변경 이력까지 남기는 방식은 별도의 검증 설계다.

특히 FDS에서 증적을 위해서는 어떤 정의 버전, 어떤 입력 범위, 어떤 상태/기한 경과 여부의 값으로 의사결정했는지를 기록하는 것이 중요하다. 개인식별정보나 민감한 원천값을 무조건 로그에 남기지 말고 접근 통제·보존 정책을 적용한다.

## 7. 공통 플랫폼 설계로 가져올 수 있는 것

다음은 FeatInsight에서 영감을 받은 일반화된 설계 제안이다. 사례 시스템의 구현 사실과 구분한다.

```yaml
# 개념 예시: 실제 제품의 schema가 아님
name: account_activity_v1
entity: account_id
event_time: event_time
features:
  txn_count_1h:
    aggregation: count
    window: 1h
  txn_amount_1h:
    aggregation: sum
    input: amount
    window: 1h
owner: risk-platform
version: 1
serving:
  freshness_target_seconds: 10
  max_staleness_seconds: 60
  on_stale: mark_unavailable
```

- 공통 정의에서 배치/스트림용 실행 계획을 생성하되 복잡한 Python UDF는 엔진별 지원 조건 및 재현 테스트를 별도로 관리한다.
- 과거 학습에는 Lakehouse, 온라인 저지연 조회에는 KV 저장소, 실시간 분석·대량 조회에는 OLAP를 사용할 수 있다. 하나의 엔진으로 해결해야 한다는 전제는 없다.
- 서비스별 계약에 freshness 및 max-staleness를 분리한다. 추천에서 오래된 임베딩으로 제한적 대체가 가능하더라도 FDS의 누락 피처를 임의의 정상값 0으로 바꾸면 안 된다. 실제 실패 정책은 모델 소유자와 합의한다.
- 변경은 신규 버전 병렬 배포 → backfill → shadow 비교 → 점진적 전환 순서로 처리한다. 이전 모델은 기존 피처 버전을 계속 읽을 수 있어야 한다.

### 운영 지표와 검증

- 온라인 API 응답 p95/p99와 키별 핫스팟.
- 이벤트 발생부터 온라인 조회 가능까지의 지연, 늦은 이벤트 및 누락률.
- 배치 대비 온라인 검증 불일치율, 피처별 null/default 비율.
- 배포 버전과 사용 버전의 차이, backfill 진척, 상태 저장 비용.
- FDS와 추천 트래픽 간 자원 격리 및 장애 영향 범위.

## 8. 복습 및 심화 실험

1. Feature View와 Feature Service를 분리하는 이유는 무엇인가?
2. 모델에 전송된 피처와 이벤트 시각 기준 학습 피처가 달라지는 경우 세 가지를 설명해 보자.
3. 1시간 COUNT, 7일 DISTINCT, 최근 TOP K는 서로 어떤 상태가 필요한가?
4. 합성 이벤트로 온라인/오프라인 비교를 하고 중복·늦은 도착·타임아웃을 주입해 보자. 각 경우 10:00의 실제 응답과 재계산 값을 분리하여 기록하자.
5. 요청 계산 방식과 미리 계산한 KV 조회를 같은 workload로 벤치마크하고 p95/p99, 이벤트 freshness, 저장 비용을 비교하자.

## 참고 자료

- [FeatInsight 논문 (arXiv:2504.00786v1, 2025-04-01), §2, §3.2, §3.3](https://arxiv.org/html/2504.00786v1)
- [FeatInsight 공개 소스 및 README](https://github.com/4paradigm/FeatInsight)
- [OpenMLDB 실행 모드 공식 문서 (main)](https://openmldb.ai/docs/en/main/quickstart/concepts/modes.html)
- [OpenMLDB 실시간 엔진 자료구조 (main)](https://openmldb.ai/docs/en/main/reference/arch/core_data_structure.html)
- [FeatInsight Quickstart (main)](https://openmldb.ai/docs/en/main/app_ecosystem/feat_insight/quickstart.html)

관련 글: [Airbnb Chronon과 실시간 임베딩 피처 갱신]({{ '/notes/airbnb-chronon-realtime-recommender/' | relative_url }}).
