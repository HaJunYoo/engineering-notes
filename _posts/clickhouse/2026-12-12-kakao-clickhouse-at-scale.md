---
title: "카카오의 ClickHouse 운영 사례: 병합 여유가 있는데 왜 part가 쌓였을까?"
description: "if(kakao)26 발표에서 콜드 스토리지 재시작 장애와 Keeper 병목을 살펴보고, 적재를 최종 샤드와 파티션에서 봐야 하는 이유를 정리합니다."
tags: [ClickHouse, Observability, 데이터 엔지니어링]
track: clickhouse
study_order: 30
level: "심화"
study_minutes: 16
short_title: "카카오 사례: 재시작과 작은 Part"
quick_example: "병합 워커에 여유가 있는데도 작은 Part가 계속 쌓이는 상황이다. 병합 실행 자원뿐 아니라 병합 작업이 만들어지는 경로와 Keeper 응답을 확인해 보자."
takeaways:
  - "기동 지연은 원격 데이터 전체 다운로드가 아닌 메타데이터 로딩 병목일 수 있다."
  - "Merge Pool에 여유가 있어도 Keeper 지연이나 작은 Part의 과다 생성으로 병합이 밀릴 수 있다."
  - "수집 배치 크기보다 실제 샤드·파티션에 기록되는 Part 수를 관찰한다."
reading_route: "수집·저장 구조 → 사례 1 기동 장애 → 사례 2 Part 병목 → 운영 점검"
glossary:
  - term: "Merge Pool"
    definition: "백그라운드 병합 작업이 사용할 수 있는 실행 자원."
  - term: "Keeper"
    definition: "ClickHouse 복제 등에서 메타데이터와 조정에 사용하는 서비스."
  - term: "콜드 스토리지"
    definition: "오래된 데이터를 보관하는 상대적으로 저비용의 저장 계층."
---

**Merge Pool에 자리가 남아 있다고 해서 병합이 잘 돌아간다는 뜻은 아니다.** 카카오의 관측 플랫폼에서는 Keeper 응답이 느리고, 적재 배치가 여러 샤드와 파티션으로 쪼개지면서 작은 part가 쌓였다. 또 다른 장애에서는 콜드 스토리지의 메타데이터 로딩이 늦어져 서버가 기동을 끝내기 전에 헬스체크에 실패했다.

이 글은 김명준·장석현의 [if(kakao)26 공개 발표](https://if.kakao.com/2026/session?sessionId=72)를 바탕으로 정리했다. 아래 수치는 발표 환경에서 보고한 것이며 별도로 재현하지 않았다.

## 적재와 조회 경로를 먼저 그려보기

카카오는 전사 서비스의 메트릭·로그·트레이스를 OpenTelemetry로 수집하고, Grafana와 AI 에이전트로 조회·분석할 수 있게 했다. 수집기는 OpenTelemetry 입력 스키마에 맞춰 보내고, ClickHouse는 `Null` 엔진으로 받은 블록을 증분 Materialized View로 변환해 MergeTree 계열 테이블에 저장했다.

**입력 형식과 저장 모델을 분리**한 덕분에 수집기 배포 없이 저장 구조를 바꿀 수 있었다. `Null` 테이블 자체에는 원본이 남지 않으므로, 재처리가 필요하면 수집 경로에서 원본을 다시 공급할 수 있어야 한다. [영상 0:39–2:49](https://www.youtube.com/watch?v=SL06w0M2fbM&t=39s) · [ClickHouse의 Null과 MV 예시](https://clickhouse.com/blog/using-materialized-views-in-clickhouse)

발표 초반의 기본 구조에서는 `Distributed` 테이블이 쓰기를 여러 샤드로 분배했다. 각 샤드는 최근 데이터를 로컬 디스크에 두고, 보관 정책에 따라 오래된 데이터를 S3 호환 오브젝트 스토리지로 옮겼다. 조회에서도 `Distributed`가 각 샤드로 서브쿼리를 보내고 결과를 모았다.

두 장애는 이 구조의 서로 다른 구간에서 터졌다. 첫째는 **재시작 때 part를 다시 여는 구간**, 둘째는 **평상시 새 part를 만들고 합치는 구간**이다. [영상 1:44–3:20](https://www.youtube.com/watch?v=SL06w0M2fbM&t=104s)

## 사례 1. 포트는 열렸지만 테이블은 준비되지 않았다

### 데이터 용량보다 메타데이터 요청 수가 문제였다

Pod가 재시작돼도 디스크와 오브젝트 스토리지에 저장된 데이터는 남지만, 프로세스 메모리는 비워진다. ClickHouse는 part를 찾아 조회에 사용할 수 있도록 필요한 메타데이터를 다시 읽는다. **오래된 컬럼 데이터 전체를 내려받는 작업이 아니다.** 그래도 콜드 part가 많으면 원격 저장소에 요청이 몰린다.

카카오는 자사 S3 호환 스토리지에 과도한 부하가 걸리지 않게 요청량을 제한했고, 읽어야 할 요청이 계속 늘면서 테이블 로딩이 느려졌다. 발표에서는 [`system.asynchronous_loader`](https://clickhouse.com/docs/reference/system-tables/asynchronous_loader)로 로딩 시간을 확인할 수 있다고 설명했다.

[영상 4:25–6:55](https://www.youtube.com/watch?v=SL06w0M2fbM&t=265s)

가령 준비에 12만 건의 스토리지 요청이 필요하고 초당 1,000건까지만 처리할 수 있다면, 요청 처리만으로 최소 약 120초가 걸린다. **원리 설명용 가정**이며 카카오 실측값이 아니다. 실제 시간에는 캐시, 네트워크, 재시도, 로딩 작업의 의존성도 영향을 준다. 저장 비용을 낮추는 계층화 정책이 기동 시간까지 줄여주지는 않는다는 게 핵심이다.

### 왜 헬스체크까지 실패했나

<figure class="note-figure">
  <img src="{{ '/assets/diagrams/kakao-restart-loop.svg' | relative_url }}" alt="콜드 part 메타데이터 로딩 지연으로 쿼리가 대기해 서버 풀이 포화되고, liveness 실패로 Pod가 다시 시작된다." width="480" height="382" loading="eager" decoding="async">
  <figcaption>그림 1. 발표에서 설명한 재시작 악순환. 점선은 Pod 재시작이 테이블 로딩을 다시 일으키는 경로다.</figcaption>
</figure>


1. 비동기 DB 로딩에서는 서버가 먼저 연결을 받는다. 아직 준비되지 않은 테이블을 조회하거나 적재하려는 요청은 테이블이 열릴 때까지 대기한다.
2. 대기 중인 SELECT·INSERT·분산 서브쿼리가 서버 풀의 연결 처리 스레드를 점유했다. 카카오 구성에서는 HTTP liveness 검사도 같은 풀을 사용했다. **CPU가 쿼리를 처리하느라 꽉 찬 것이 아니라, 스레드가 로딩을 기다리다 소진된 것**이다.
3. 검사 요청에 스레드를 내줄 수 없게 되자 kubelet은 컨테이너를 재시작했다. 로딩을 끝내기 전에 다시 시작하므로 다음 시도에서도 같은 로딩과 대기가 반복됐다. [영상 7:12–10:11](https://www.youtube.com/watch?v=SL06w0M2fbM&t=432s)

### 무엇을 바꿨나

- **테이블 로딩 후에 연결 수락:** `async_load_databases=false`로, 카카오의 해당 환경에서는 접속 자체를 늦춰 초기 대기 쿼리가 풀을 채우지 않게 했다. 그 동안 접속이 거부되므로 조회가 다른 복제본으로 넘어가는지, 수집기가 재시도해 유실 없이 이어지는지 검증했다.
- **startup probe로 기동 시간을 따로 확보:** 시작이 끝나기 전에 liveness를 적용하지 않게 했다. Kubernetes에서 startup은 초기 기동, readiness는 트래픽을 받을 준비, liveness는 계속 실행할 수 있는지를 구분한다. startup이 계속 실패해 허용 횟수를 넘으면 결국 재시작하므로, 기동 시간은 빈 테스트 환경이 아니라 충분한 콜드 part가 있는 상태에서 재야 한다. [Kubernetes probe 문서](https://kubernetes.io/docs/concepts/workloads/pods/probes/)
- **스토리지 요청 상한 조정:** 테스트를 거쳐 스토리지에 무리가 없는 선에서 상한을 높였다. 앞의 조치가 재시작 악순환을 끊었다면, 이 조치는 그 안에서 **로딩 자체를 단축**하는 역할이었다. [영상 10:27–11:30](https://www.youtube.com/watch?v=SL06w0M2fbM&t=627s)

모든 클러스터에서 비동기 로딩을 끄라는 뜻은 아니다. 먼저 **프로세스 시작 → 포트의 첫 응답 → 대표 테이블의 첫 성공 → 조회·적재 정상화**를 따로 기록하면 무엇을 바꿔야 하는지 판단하기 쉽다.

## 사례 2. Merge Pool은 비어 있는데 작은 part가 쌓였다

### 병합할 자리가 없는 것과, 병합 작업이 안 들어오는 것은 다르다

MergeTree의 part는 기존 파일 뒤에 데이터를 덧붙이는 단위가 아니다. INSERT로 새 part를 만들고, 병합은 여러 part를 읽어 더 큰 part를 만든다. 카카오가 관측한 정상 구간에서는 part가 늘 때 Merge Pool 사용량도 함께 올랐지만, 장애 구간에서는 **part는 늘고 풀에는 여유가 남았다**. 실행하는 쪽만 보면 원인이 보이지 않는 상황이었다.

[영상 11:46–13:38](https://www.youtube.com/watch?v=SL06w0M2fbM&t=706s)

복제 테이블에서는 ClickHouse가 어떤 part를 합칠 수 있는지 확인하고, Keeper의 복제 로그에 병합 작업을 등록한다. 복제본이 그 작업을 받아 실행한다. 실제 데이터 파일을 읽고 합치는 주체는 **ClickHouse 노드**, 여러 복제본이 공유하는 작업 상태를 조율하는 주체는 **Keeper**다.

발표 그래프에서는 Keeper 응답이 늦어진 구간에 병합 배정량이 줄었고, 동시에 part 수가 늘었다. 실행에 들어간 작은 병합은 금방 끝나는데 다음 작업이 충분히 오지 않아 풀이 비어 보일 수 있었다. [영상 13:38–15:51](https://www.youtube.com/watch?v=SL06w0M2fbM&t=818s) · [복제 큐의 MERGE_PARTS 작업](https://clickhouse.com/docs/reference/system-tables/replication_queue)

### 큰 배치가 왜 작은 part로 쪼개졌나

적재 입구에서 본 배치 크기와 최종 part 크기는 다르다. `Distributed`가 먼저 **샤드별로** 나누고, 각 샤드의 저장 테이블은 다시 **파티션별로** 나눈다. 늦게 도착한 데이터가 여러 날짜에 걸치면 한 배치가 더 많은 파티션을 건드린다.

예를 들어 12만 행이 12개 샤드와 10개 날짜 파티션에 균등하게 흩어진다면 샤드·파티션 조합당 평균은 1,000행이다. 이는 설명용 숫자이며 한 조합당 실제 생성 part 수도 블록 구성에 따라 달라진다.

발표에서는 오래된 날짜 파티션에 생긴 작은 part가 병합 후보로 자주 선택됐고, 그 사이 상대적으로 큰 part가 생기던 다른 파티션에서 누적이 계속됐다고 설명했다. 항상 오래된 파티션을 먼저 병합한다는 규칙이 아니라, **제한된 병합 배정이 어떤 파티션에 쓰였는지**가 이 사례에서 중요했다.

새 part가 많아질수록 복제 메타데이터와 병합 작업도 늘어 Keeper에 더 많은 부담을 준다. [영상 16:07–17:47](https://www.youtube.com/watch?v=SL06w0M2fbM&t=967s)

### Keeper 응답을 줄이고, part 생성 자체도 줄였다

<figure class="note-figure">
  <img src="{{ '/assets/diagrams/kakao-ingest-paths.svg' | relative_url }}" alt="분산 테이블에서 여러 샤드로 나누던 쓰기에서 GSLB를 거쳐 한 샤드의 로컬 테이블에 쓰는 방식으로 변경했다." width="480" height="290" loading="lazy" decoding="async">
  <figcaption>그림 2. 적재 경로의 변화. 같은 샤드로 가는 큐 파일을 묶는 중간 개선은 표에 따로 설명했다.</figcaption>
</figure>


| 변경 | 무엇을 해결했나 | 남은 점검 |
| --- | --- | --- |
| 같은 가용 영역의 Keeper 우선 연결 | 노드별 라운드로빈이 클러스터 전체에선 연결을 고르게 나누지 못했다. 같은 영역을 우선해 존 간 왕복과 연결 편중을 완화했다. | 존 장애 시 다른 Keeper로 연결이 넘어가는지 본다. |
| Keeper 로그 디스크를 SATA SSD에서 NVMe SSD로 전환 | Raft 로그를 지속시키는 디스크 동기화가 요청 응답에 미치는 영향을 줄였다. | 평균보다 피크 지연과 병합 배정량을 함께 본다. |
| `Distributed` 백그라운드 전송에서 같은 샤드행 파일을 묶음 | 샤드가 한 요청에서 받는 행 수를 늘렸다. | 샤드 분할과 로컬 큐 파일 쓰기·읽기는 여전히 남았다. 서버의 `async_insert` 버퍼와는 다른 단계다. |
| GSLB로 선택된 한 샤드의 로컬 테이블에 직접 INSERT | 한 요청을 여러 샤드로 나누지 않아 원래 배치를 더 크게 유지했다. 조회는 기존 `Distributed` 테이블을 그대로 썼다. | 샤드 내 파티션 분할은 여전히 가능하다. 샤드 쏠림·우회·재시도 중복을 별도로 점검한다. |

[영상 18:05–21:38](https://www.youtube.com/watch?v=SL06w0M2fbM&t=1085s) · [Distributed 백그라운드 전송 설정](https://clickhouse.com/docs/reference/engines/table-engines/special/distributed)

**로컬 적재 전환 뒤 발표에서 보고한 변화**는 **part 생성 약 86% 감소, 병합 횟수 약 78% 감소, Keeper 트랜잭션 약 38% 감소**였다. 발표는 앞선 개선과 함께 전환 결과를 설명하며, 이 숫자를 다른 환경에서 재현할 수 있다는 뜻은 아니다.

또한 병합 횟수가 줄었다는 숫자만으로는 좋은 결과인지 알 수 없다. 활성 part와 복제 지연이 안정적인 상태에서 적은 병합으로 같은 데이터를 처리할 때 의미가 있다. [영상 21:38–22:12](https://www.youtube.com/watch?v=SL06w0M2fbM&t=1298s)


<figure class="note-figure">
  <img src="{{ '/assets/diagrams/kakao-reported-reductions.svg' | relative_url }}" alt="카카오 발표 기준 part 생성 약 86%, 병합 횟수 약 78%, Keeper 트랜잭션 약 38% 감소." width="480" height="288" loading="lazy" decoding="async">
  <figcaption>그림 3. 발표에서 보고한 전환 후 상대 감소율. 전환 전 절대 건수와 측정 기간은 이 글에서 확인하지 못했다.</figcaption>
</figure>

## 운영에 가져갈 점검 순서

| 먼저 물을 질문 | 같은 시간축에서 볼 것 |
| --- | --- |
| 재시작이 느린 건 로딩 때문인가, 준비 전 재시작 때문인가? | `system.asynchronous_loader`의 작업 상태·소요 시간, 스토리지 메타데이터 요청·제한, Pod 재시작과 대표 쿼리 첫 성공 시각 |
| 작은 part는 어디서 얼마나 생기나? | `system.part_log`의 `NewPart` 생성률·행 수와 `system.parts`의 활성 part 수를 노드·테이블·파티션별로 비교 |
| 병합 실행이 느린가, 작업 배정이 늦는가? | `system.merges`의 현재 실행 작업, `system.replication_queue`의 `MERGE_PARTS` 대기 시간·예외, Keeper 응답 지연을 함께 비교. 큐가 비었다고 배정이 정상이라는 뜻은 아니다. |
| 적재 경로를 바꿔도 데이터가 같은 곳에 잘 들어가나? | 최종 샤드·파티션별 행 수와 part 생성량, 장애 복구 뒤 재처리 누락·중복, 대시보드에서 데이터가 보이는 지연 |

첫 확인으로는 아래처럼 활성 part가 몰리는 파티션을 찾는다. **이 쿼리는 실행한 노드의 스냅샷**이다. 여러 샤드에서 비교할 때 샤드와 복제본을 구분하고, 복제본에 있는 같은 데이터를 합산해 실제 적재량으로 해석하지 않는다.

```sql
SELECT
    database,
    table,
    partition_id,
    count() AS active_parts,
    quantile(0.5)(rows) AS median_rows_per_part,
    sum(bytes_on_disk) AS disk_bytes
FROM system.parts
WHERE active AND database = 'observability'
GROUP BY database, table, partition_id
ORDER BY active_parts DESC
LIMIT 20;
```

## 복습과 다음 실험

- 테이블은 계속 로딩 중인데 probe만 처리되지 않는다면, CPU와 메모리 외에 어떤 시각과 대기 지표를 비교해야 할까?
- Keeper 지연이 커지면서 Merge Pool 사용률과 병합 배정량이 동시에 내려갔다면 풀 크기를 늘리는 게 도움이 될까?
- **다음 실험:** 테스트 환경에서 총 입력 행 수는 고정하고, 한 배치가 걸치는 날짜 파티션 수만 바꾼다. 발신 측 배치 크기, 최종 파티션별 `NewPart` 개수, 대표 조회의 p95를 나눠 기록한다. 그다음 같은 샤드행 전송을 묶었을 때 어느 지표가 먼저 바뀌는지 비교한다.

관련 글: [Lightweight UPDATE의 patch part]({{ '/notes/clickhouse-lightweight-update/' | relative_url }}) · [샤드별 INSERT 성공과 재시도]({{ '/notes/clickhouse-insert-transactions/' | relative_url }}). 이 발표는 Lightweight UPDATE 도입 사례가 아니다. 공통점은 part를 만드는 속도와 처리하는 속도를 따로 봐야 한다는 것이다.
