---
title: "Uber ML Firehose: 모델이 실제 사용한 피처를 학습 데이터로 남기는 이유"
description: "PIT 조인과 실제 추론값의 차이, Uber의 피처 로깅·노출 이벤트 조인, Flink 상태 관리와 학습·감사 경계를 살펴본다."
tags: [Feature Store, Flink, 추천 시스템, FDS, 데이터 엔지니어링]
track: feature-store
study_order: 70
level: "중급"
study_minutes: 16
short_title: "Uber: 추론 피처 로깅과 재현성"
quick_example: "10시에 모델은 최근 활동 수 8을 받았다. 3분 뒤 도착한 과거 이벤트를 포함해 학습 데이터를 다시 계산하면 9가 된다. 더 나아가 조회 장애로 모델이 기본값 0을 받았을 수도 있다."
takeaways:
  - "발생 시각 기준 재계산, 가용 시각 기준 복원, 모델이 실제 받은 값은 서로 다르다."
  - "추론 직전에 사용된 피처와 이후 노출·반응을 연결하면 학습과 서빙의 입력 차이를 줄일 수 있다."
  - "선별 학습 로그와 의사결정 감사 기록의 보존 목적을 분리해야 한다."
reading_route: "1–3절(문제·동작·예제) → 4–6절(Flink·비용·운영) → 7절(복습·검증)"
glossary:
  - term: "Training-serving skew"
    definition: "학습할 때와 추론할 때 모델에 들어가는 데이터나 처리 방식이 달라지는 문제."
  - term: "Point-in-time join"
    definition: "관측 시점을 기준으로 미래 정보가 섞이지 않게 피처를 가져오는 방식."
  - term: "Inference log"
    definition: "특정 예측 요청에서 실제 사용한 입력 및 관련 버전을 남긴 기록."
  - term: "Impression"
    definition: "추천 후보가 실제 사용자에게 표시되었다는 이벤트."
  - term: "Fallback"
    definition: "정상 조회가 실패하거나 값이 오래된 경우 사용하는 대체 값 또는 경로."
---

## 1. Point-in-time 조인이 맞아도 당시의 입력과 다를 수 있다

최근 1시간 동안 발생한 행동 수를 추천 모델에 넣는다고 가정하자.

- 10:00: 실시간 피처 스토어에서 **8**을 조회해 예측 P1을 수행한다.
- 10:03: 09:59에 발생했던 이벤트가 늦게 반영되어 피처가 **9**가 된다.
- 10:04: 또 다른 예측 P2에서 피처 조회가 실패해 모델에는 대체 값 **0**이 들어간다.

다음 날 오프라인 테이블에서 10:00 기준으로 발생 시각만 필터링하면 P1은 9로 계산된다. 미래에 발생한 이벤트를 쓰지는 않았지만, 10:00에 아직 알려지지 않은 데이터를 이용한 셈이다.

조회 가능 시각(visible time)을 추가하면 P1=8을 복원할 수 있다. 그러나 P2에 9를 복원해도 모델이 받은 값은 0이었다. 저장소의 올바른 값과 모델의 실제 입력은 같은 개념이 아니다.

| 목적 | P1 (10:00) | P2 (10:04) |
|---|---:|---:|
| 이벤트 발생 시각으로 재계산 | 9 | 9 |
| 조회 가능 시각까지 고려 | 8 | 9 |
| 실제 모델 입력을 기록 | 8 | 0 |

이 값들은 설명용 가정이다. [Feast의 PIT 조인 공식 문서](https://docs.feast.dev/getting-started/concepts/point-in-time-joins)는 엔티티별 과거 시점에서 TTL 범위 내의 피처를 가져오는 원리를 설명한다. 이는 역사적 조회의 중요한 기반이지만, 별도로 기록하지 않은 요청 시점의 장애·대체 값·모델별 변환까지 복원한다는 뜻은 아니다.

Google의 [Rules of ML, Rule 29–32](https://developers.google.com/machine-learning/guides/rules-of-ml#training-serving_skew)도 추론 입력을 기록하고 학습에 활용하는 방식을 권장한다. 공유 변환 로직과 함께 적용할 수 있으며, 서로 대체하는 기술이 아니다.

## 2. Uber가 실제로 바꾼 데이터 경로

[Uber Engineering의 2026-09-22 공개 글](https://www.uber.com/us/en/blog/taming-ml-firehose/)은 추천 모델의 학습 데이터가 여러 로그·Hive 테이블의 ETL에서 생성되면서, 추론 경로의 문자 정규화와 다른 값이 들어가는 등의 문제를 소개한다.

Uber는 추론 엔드포인트에서 허용된 피처만 기록한다. 실제 노출 이벤트는 앱에서 별도로 발생하며, Flink가 두 Kafka 흐름을 시간 기준으로 연결한다. 이렇게 결합된 기록을 오프라인 저장소에 쌓아 다음 모델의 학습에 활용한다. (원문 *Our Solution*, *Online Architecture Deep Dive*.)

<figure class="note-figure">
  <img src="{{ '/assets/diagrams/uber-feature-log-flow.svg' | relative_url }}" width="480" height="618" style="max-width:100%;height:auto;" loading="eager" decoding="async" alt="추천 추론에서 사용한 피처와 앱에서 발생한 노출 이벤트가 독립적으로 Kafka에 기록된다. Flink가 예측과 노출을 연결하여 학습용 데이터를 만들지만 별도의 감사 기록은 필터링된 학습 데이터와 목적이 다르다.">
  <figcaption>그림 1. Uber의 공개 설명과 별도 설계 제안을 구분한 데이터 흐름. 파란색은 공개 사례를 재구성한 경로이며, 점선으로 표시한 별도 감사 경로는 설명용 제안이다. 원문의 도판을 복제하지 않았다.</figcaption>
</figure>

여기서 중요한 구분은 두 가지다.

**첫째, 추론 시 생성되는 피처 로그는 노출 로그와 다르다.** 후보 100개에 점수를 매겼다고 해서 사용자가 100개를 모두 본 것은 아니다. 사용자에게 실제 표시된 후보를 알아야 학습 대상과 반응을 제대로 해석할 수 있다.

**둘째, 학습 목적의 선별 로그는 전체 요청의 감사 기록이 아니다.** 추천 학습에 유용한 일부 로그만 남기는 정책과 모든 중요 의사결정을 검증하는 정책은 다른 요구다.

## 3. 5분 동안 연결을 기다리는 예시

합성 예제에서 P1과 P2의 요청 로그 및 노출 로그가 다음과 같이 도착한다고 가정한다. 실제 Uber의 운영 시간이나 키 스키마가 아니다.

| 예측 ID | 예측 시각(분) | 기록된 값 | 노출 시각(분) |
|---|---:|---:|---:|
| P1 | 0 | 8 | 2 |
| P2 | 4 | 0 | 12 |

가상의 조인 범위를 요청 시각부터 5분 뒤까지로 정한다. 동일 예측 ID로 연결하고, 노출 시각이 범위에 들어오는 행만 출력한다.

- P1: 2−0=2분 → 연결 성공. 학습용 행에 feature=8을 사용한다.
- P2: 12−4=8분 → 연결 범위 밖. 이 경로에서 학습용 행이 나오지 않는다.

P2가 출력되지 않는 것을 보고 클릭하지 않았다고 결론지으면 안 된다. 실제 노출은 있었지만 허용된 시간 범위 밖에 있었기 때문이다. 노출 자체도 최종 클릭·주문 정답과는 별개다. 학습 목표에 맞는 후속 라벨과 관측 종료 시점이 필요하다.

다음 코드는 **합성 데이터의 값 복원과 시간 조건을 검증하는 Python 예제**다. Flink 실행이나 Uber 실제 처리량의 재현이 아니다.

```python
# 사건 발생 시각, 조회 가능 시각. 단위: 10:00 기준 분.
events = [(-10, -9)] * 8 + [(-1, 3)]
predictions = {"P1": (0, 8), "P2": (4, 0)}
impressions = {"P1": 2, "P2": 12}

def replay(t, require_visible):
    return sum(
        event < t and (not require_visible or visible <= t)
        for event, visible in events
    )

joined = {}
for key, (t, actual) in predictions.items():
    if 0 <= impressions[key] - t <= 5:
        joined[key] = actual
    print(key, replay(t, False), replay(t, True), actual)

assert joined == {"P1": 8}
assert replay(0, False) == 9
assert replay(0, True) == 8
assert replay(4, True) == 9
assert predictions["P2"][1] == 0
```

실행 결과(동일 입력, Python 3.12.16; assert 모두 통과):

```text
P1 9 8 8
P2 9 9 0
```

이 예제의 모든 이벤트는 최근 1시간 안에 발생한다. 실제 윈도우에서는 하한, 시간대, 동시 이벤트와 정정·삭제 정책을 명시해야 한다.

## 4. 심화: Flink는 왜 상태와 시간 경계가 필요할까?

두 Kafka 스트림은 서로 다른 순서로 도착할 수 있다. 예측 레코드를 저장해 두고 노출이 뒤늦게 오면 같은 키를 찾아 결합해야 한다. 반대로 노출이 먼저 처리될 수도 있다.

[Apache Flink 2.1.1 DataStream Joining 문서](https://nightlies.apache.org/flink/flink-docs-release-2.1/docs/dev/datastream/operators/joining/#interval-join)는 같은 키와 상대적인 event-time 범위로 두 스트림의 레코드를 연결하는 Interval Join을 설명한다. 이 API는 inner join이므로 대응 레코드가 없으면 출력되지 않는다.

공식 [release-2.1.1 IntervalJoinOperator.java](https://github.com/apache/flink/blob/release-2.1.1/flink-runtime/src/main/java/org/apache/flink/streaming/api/operators/co/IntervalJoinOperator.java)의 흐름도 확인할 수 있다.

1. processElement1/2: 각 입력을 해당 키의 버퍼에 보관하고 반대쪽 버퍼의 허용 시간 범위 레코드를 찾는다.
2. processElement: 현재 워터마크보다 이전인 레코드는 side output이 지정된 경우 그곳으로 보내고, 아니면 조인에서 제외한다. 범위가 맞는 레코드는 사용자 함수에 전달한다.
3. onEventTime: 등록된 event-time 정리 타이머에서 만료된 버퍼 항목을 제거한다.

이는 Flink 공개 API의 구현 예이며 Uber가 동일 연산자를 사용했다고 단정할 수 없다. 실제로는 예측 후보가 여러 개이므로 요청 ID와 후보 ID, 노출 ID를 포함하는 복합 키와 중복 처리 정책이 필요할 수 있다.

### Join 윈도우와 워터마크는 같은 것이 아니다

시간 범위가 5분이라면 두 레코드의 이벤트 시각 차이가 5분 이내라는 뜻이다. 워터마크는 데이터 흐름의 event-time 진행을 나타낸다. 이벤트 시각은 범위 안에 있지만 물리적으로 늦게 도착해 상태가 이미 정리되었다면 매칭되지 않을 수 있다.

Uber는 원문 *Impression Filtering*에서 session-to-impression 시간의 90번째 백분위수를 고려해 수 분 정도의 상태 보유 범위를 선택했다고 설명한다. 정확한 interval 길이는 미공개다. 그 범위를 FDS의 이상거래 확정 라벨 보존 기간으로 그대로 사용하는 것은 타당하지 않다.

## 5. 피처 로그 비용은 얼마나 커질까?

추론 로그는 입력당 작게 느껴져도 요청량과 후보 수를 곱하면 커진다. 아래는 설명용 가정이다.

- 초당 10,000개 예측 레코드(요청이 아니라 로그 단위로 집계)
- 레코드당 2 KB, 24시간 전체 로깅
- 10,000 × 2,000 × 86,400 = **1.728 TB/일** (십진 단위)

10%를 단순 무작위로 표본 추출하면 약 172.8 GB/일이 된다. 복제·압축·메타데이터·소비자 트래픽은 제외했다. 노출을 나중에 필터링하면 오프라인 저장 비용을 줄이는 데 도움이 되지만, 최초 Kafka 전송 비용은 이미 발생한다.

그래서 피처 수, 직렬화 크기, 샘플 정책, 조인 상태 크기를 따로 최적화해야 한다. 필요한 피처만 선택하는 allowlist, 반복되는 긴 이름을 ID로 치환하는 방식, 배열별 후보 연결 키 등이 비용 절감 수단이다. 이름 ID 사전은 모델 및 schema version에 맞춰 보존해야 과거 로그를 해석할 수 있다.

### Uber가 공개한 운영 관측

아래 수치는 [원문 Feature Allow List, Scaling Requires Profiling, State Management, Conclusion](https://www.uber.com/us/en/blog/taming-ml-firehose/)이 보고한 해당 운영 사례다.

| 항목 | 보고 결과 |
|---|---|
| 허용 목록 | payload 크기 약 4–5배 축소 |
| 조인 운영 | pre-join 512 / join 768 parallelism |
| 기존 상태 문제 | checkpoint 크기 증가량 12 TB/h 초과 수준 |
| 정합성 | 기존 불일치율 10% 초과였던 일부 핵심 피처에서 0% |
| 학습 가용성 | 여러 우선순위 피처의 SLA가 수 일에서 수 시간으로 개선 |

전체 피처의 불일치가 사라졌다는 주장이나 온라인 조회 지연 SLA가 아니다. 실험 기간, 분모, 표본의 상세 구성과 하드웨어는 공개 글에서 확인되지 않는다.

원문은 RocksDB 상태 부담에 대응해 필요한 메타데이터만 저장하고 조인 직후 상태를 정리하며 중복을 제거했다고 설명한다. 다만 매칭 후 즉시 제거하려면 한 예측에 복수의 유효 노출이 발생할 가능성 등 cardinality와 재처리 정책을 먼저 검토해야 한다.

## 6. Feature Store 설계에서 분리할 세 가지 계약

여기부터는 공개 사례를 바탕으로 한 **설계 제안**이다. 특정 기업의 실제 구현이라고 주장하지 않는다.

### A. 과거 피처 재계산 계약

정의 버전·원천 스냅샷·이벤트 시각 기준으로 데이터를 재계산한다. 신규 피처 실험, 롤백, 과거 데이터를 포함한 모델 학습에 필요하다.

### B. 실제 추론 입력 계약

모델 호출 직전의 의미 있는 입력과 상태를 기록한다. 학습용 표본 로그는 필요한 필드만 포함할 수 있다. 대체값 결정 **후** 모델에 전달된 값을 캡처하지 않으면 조회값만 기록하고도 재현했다고 착각할 수 있다.

예시 필드: `prediction_id`, `candidate_id`, `model_version`, `feature_definition_version`, `input_schema_version`, `actual_value`, `revision`, `fallback_reason`, `request_time`. 벡터나 민감한 값은 필요한 범위만 보호된 저장소에 남기고 포인터를 사용할 수 있다.

### C. 라벨 결합 및 의사결정 증적 계약

노출, 클릭, 구매 또는 업무별 확정 결과를 적절한 시간 범위·ID로 연결한다. 학습용 데이터는 표본을 선택하고 라벨 관측이 끝난 행을 저장할 수 있다.

FDS와 같이 판단 재현이 중요한 곳에서는 샘플링·로그 보존·재처리·접근 권한을 요구사항에 맞게 별도로 정한다. 실제 입력 로그만으로 모델 출력까지 완전히 동일하게 재현된다고 보장할 수는 없다. 실행 버전과 설정, 모델 artifact 및 외부 의존 상태 등도 필요할 수 있다.

### 운영 지표

| 관측 지표 | 진단 목적 |
|---|---|
| logged / eligible predictions | 추론 로깅의 커버리지 |
| matched / eligible impressions | 라벨 결합 커버리지 |
| late / unmatched rate | 시간 범위·지연·키 이상 |
| fallback rate / input mismatch | 실제 입력과 계산값의 경계 |
| bytes / logged prediction | 네트워크·저장 비용 |
| input-to-training lag | 학습 데이터 가용성 |
| state bytes / checkpoint time | 조인 부하와 장애 복구 비용 |

분모와 측정 기간은 정책별로 고정해야 한다. 로그를 남기기로 한 예측의 손실과 정책상 제외된 예측을 섞지 않는다. 노출·서비스 품질·사용자 그룹별 커버리지 차이도 살펴본다. Google의 [Rule 30](https://developers.google.com/machine-learning/guides/rules-of-ml#training-serving_skew)은 표본 추출 시 학습 편향을 관리하기 위한 가중치도 설명한다.

기존 [DoorDash 시퀀스 피처 글]({{ '/notes/doordash-sequence-feature-serving/' | relative_url }})에서 소개한 cap·mask·visible time은 추론 입력의 계약이었다. 이 글은 그 계약을 지킨 결과가 실제 모델로 어떻게 전달됐는지까지 추적하는 단계다.

## 7. 복습과 다음 실험

1. P1은 왜 발생 시각 기준 PIT 조회와 실제 추론값이 다를까?
2. P2는 조회 가능 시각까지 기록했는데도 실제 추론값을 왜 복원하지 못할까?
3. 조인 범위 밖에 있던 노출을 "negative label"로 쓰면 어떤 문제가 생길까?
4. 추천 학습용 표본 로그와 FDS 감사 기록의 요구사항을 어떻게 구분할까?

**실습 제안:** 같은 두 Kafka 이벤트를 정상 순서, 역순, 중복, 워터마크 이후 도착으로 각각 주입한다. 출력 행의 prediction/candidate ID와 입력값이 동일한지 확인한다. 범위 밖·타임아웃·재처리 결과는 별도로 기록한다. 다음 실험은 아직 실제 Flink 환경에서 실행한 것이 아니다.

## 참고 자료와 읽는 순서

확인일: 2027-01-02. 공개 글의 운영 수치는 발표 주체의 보고이며, 설명용 예제는 독립적으로 만든 합성 입력이다.

| 자료 | 읽을 위치 및 확인 목적 |
|---|---|
| Martin Zinkevich / Google, [Rules of Machine Learning](https://developers.google.com/machine-learning/guides/rules-of-ml), 공식 가이드(페이지 개정일 확인 범위 미확인) | Training-Serving Skew, Rules 29–32: 입력 로깅, 표본 가중치, 공유 코드 |
| Feast 프로젝트, [Point-in-time joins](https://docs.feast.dev/getting-started/concepts/point-in-time-joins), 온라인 공식 문서(버전 고정 문서 아님) | 엔티티 시간과 TTL 과거 조회 의미 |
| Chothani, Agrawal, M / Uber Engineering, [Taming the ML Firehose: Scaling Feature Consistency](https://www.uber.com/us/en/blog/taming-ml-firehose/), 2026-09-22 | Online Architecture Deep Dive, Impression Filtering, State Management, Conclusion: 실제 사례와 보고 지표 |
| Apache Flink 프로젝트, [Joining](https://nightlies.apache.org/flink/flink-docs-release-2.1/docs/dev/datastream/operators/joining/#interval-join), 2.1.1 / [IntervalJoinOperator.java](https://github.com/apache/flink/blob/release-2.1.1/flink-runtime/src/main/java/org/apache/flink/streaming/api/operators/co/IntervalJoinOperator.java) | Interval Join 조건 및 processElement1/2, processElement, onEventTime 구현 |
