---
title: "추천 시스템의 MAB와 MMR: 콜드 스타트부터 다양성 있는 추천 서빙까지"
description: "Multi-Armed Bandit의 탐색 정책, UCB·Thompson Sampling·Contextual Bandit, MMR 재정렬을 계산 예제와 공개 연구 사례로 이해하고 실시간 피처·로그·평가 파이프라인을 설계한다."
tags: [추천 시스템, MAB, MMR, Contextual Bandit, Feature Store, 데이터 엔지니어링]
track: feature-store
study_order: 60
level: "중급"
study_minutes: 25
short_title: "MAB와 MMR: 추천 탐색·다양성"
quick_example: "뉴스 랭커가 검증된 종목 뉴스만 노출하면 신규 뉴스에 대한 학습 데이터가 쌓이지 않는다. 새로운 뉴스를 탐색하는 MAB와 비슷한 뉴스만 반복하지 않게 하는 MMR은 서로 다른 문제를 풀며 함께 사용할 수 있다."
takeaways:
  - "MAB는 콜드 스타트 전용 알고리즘이 아니라 관측 보상을 통해 탐색과 활용을 균형 있게 결정하는 순차적 의사결정 문제다."
  - "Contextual Bandit은 사용자·콘텐츠·요청 상황의 피처를 이용해 탐색을 개인화한다."
  - "MMR은 한 추천 목록에서 관련성 점수와 기존 선택 항목과의 유사도를 비교하며 탐욕적으로 재정렬한다."
  - "운영에서는 실제 노출·보상·선택 확률·정책 버전과 피처 가용 시각을 보존하고, 후보 제약과 서비스 품질을 함께 관리한다."
reading_route: "1–3절(필요성과 MAB 계산) → 4–5절(Contextual Bandit과 MMR) → 6–9절(사례·서빙·데이터·평가) → 10절(복습)"
glossary:
  - term: "Arm / Action"
    definition: "정책이 선택할 수 있는 행동. 예를 들어 뉴스, 카테고리, 추천 전략 하나."
  - term: "Reward"
    definition: "선택한 행동의 결과를 수치화한 보상. 클릭 또는 유효 읽기 여부 등."
  - term: "Exploration / Exploitation"
    definition: "새로운 정보 수집을 위한 선택 / 현재까지 가장 유망한 선택."
  - term: "Propensity"
    definition: "기록 정책이 당시 조건에서 실제 행동을 선택할 확률."
  - term: "Re-ranking"
    definition: "후보 점수와 서비스 제약을 고려해 최종 목록의 순서를 다시 결정하는 과정."
---

## 1. 왜 랭킹 모델만으로는 부족할까?

추천 서비스는 흔히 Retrieval(후보 검색) → Ranking(점수 예측) → Re-ranking(최종 조정)으로 나눈다. [Google 추천 시스템 가이드](https://developers.google.com/machine-learning/recommendation/overview/types)는 이 역할 분리와 함께 최신성·다양성을 후속 처리의 고려 사항으로 설명한다.

예를 들어 금융 뉴스 피드에 세 가지 문제가 있다고 하자.

- **관련성:** 사용자가 반도체 뉴스를 자주 읽는다. 랭커는 반도체 뉴스에 높은 예상 클릭률을 부여한다.
- **불확실성:** 오늘 처음 수집한 기사에는 반응 이력이 거의 없다. 낮거나 부정확한 점수 때문에 계속 노출되지 않을 수 있다.
- **중복:** 상위 5개가 같은 기업의 실적 발표를 다룬 재인용 기사라면 사용자가 얻을 정보량은 작다.

첫 번째 문제는 랭커, 두 번째는 MAB가 다루는 탐색과 활용, 세 번째는 MMR이 다루는 목록 내 관련성과 다양성의 문제다.

<figure class="note-figure">
  <img src="{{ '/assets/diagrams/recommendation-mab-mmr-flow.svg' | relative_url }}" width="480" height="640" loading="eager" decoding="async" alt="뉴스 후보 검색과 랭킹 후 MMR이 일반 목록을 구성하고 일부 탐색 슬롯에서 Bandit 정책이 후보를 선택한다. 실제 노출과 반응을 보상 집계에 전달하고 다음 요청의 Bandit 상태를 갱신한다.">
  <figcaption>그림 1. 설명용 추천·학습 폐루프. MMR과 MAB는 서로 다른 역할을 수행한다. 탐색 슬롯을 최종 제약 안에서 선택하는 한 가지 설계이며 모든 서비스의 고정 순서는 아니다.</figcaption>
</figure>

| 기법 | 결정할 질문 | 입력 | 출력 |
|---|---|---|---|
| Ranking | 좋아할 가능성이 높은가? | 사용자·아이템 피처 | 후보별 관련성 점수 |
| MAB | 어떤 행동을 선택하고 학습할까? | 보상 이력·불확실성·선택지 | 행동 선택 정책 |
| MMR | 어떤 조합으로 보여줄까? | 관련성·아이템 간 유사도 | 재정렬된 목록 |

## 2. MAB는 콜드 스타트를 위한 서빙 로직인가?

**콜드 스타트 해결에 유용하지만, 그것만을 위해 만들어진 기술은 아니다.** Multi-Armed Bandit은 정답을 모르는 여러 선택지 중 하나를 반복적으로 선택하며 누적 보상을 최대화하는 문제다. Epsilon-Greedy, UCB, Thompson Sampling은 이를 푸는 여러 정책이다.

### 2.1 슬롯머신 비유에서 추천으로

각 슬롯머신의 당첨 확률은 모르지만 돈을 최대한 많이 벌고 싶다. 가장 많이 당첨된 기계만 선택하는 것은 활용(Exploitation), 충분히 시도하지 않은 기계에도 기회를 주는 것은 탐색(Exploration)이다.

추천에서는 기계가 행동(arm), 당첨이 보상(reward)이다. 행동의 정의는 기사 1개, 뉴스 카테고리, 랭커 버전, 후보 생성 전략 등 서비스 목적에 따라 달라진다.

| 기호 | 추천에서의 의미 |
|---|---|
| a | 선택한 기사 또는 전략 |
| r | 유효 읽기이면 1, 아니면 0이라는 가정 |
| n | 해당 행동의 관측된 보상 수 |
| μ | 알 수 없는 실제 기대 보상 |
| μ̂ | 그동안 관측한 보상의 평균 |

선택하지 않은 뉴스가 클릭되었을지는 관측할 수 없다. 선택한 행동의 결과만 받는 성질이 Bandit feedback이다.

### 2.2 콜드 스타트가 발생하는 이유

신규 기사에 피처가 없거나 점수 추정이 불확실하면 노출이 부족해지고, 부족한 반응 로그가 다시 낮은 학습 품질로 이어질 수 있다. 탐색은 이런 자기강화 루프를 완화한다.

하지만 새 뉴스가 Retrieval 단계에서 후보로 만들어지지 않으면 후단 MAB는 선택할 수 없다. 신규 아이템의 콘텐츠 임베딩이나 메타데이터 기반 후보 생성, 신규 사용자의 세션·인기 콘텐츠 기반 초기 추천이 함께 필요하다. 클릭 이력이 없는 것이 곧 낮은 CTR이라는 뜻도 아니다.

MAB는 이미 충분히 알려진 선택지들 사이의 자원 배분에도 사용 가능하다. 추천 전략 A/B/C 중 어떤 트래픽 배분이 누적 보상에 유리할지 학습하는 것도 Bandit 문제다.

### 2.3 무엇을 최적화하는가: Regret

선택지들의 보상 분포가 고정되고 매번 하나의 행동을 고르는 고전적인 확률적 MAB를 가정한다. 가장 높은 기대 보상을 μ*, 전체 선택 수를 T, 행동 a의 선택 횟수를 N(a)라 하면 기대 누적 후회(regret)는 다음과 같다.

```text
R(T) = T × μ* - Σ_a μ(a) × E[N(a)]
```

실제 최선의 보상률을 미리 안다면 그 행동만 선택할 수 있다. 모르기 때문에 탐색 비용을 지불하지만, 장기간에는 잘 알려진 좋은 선택을 더 활용하게 된다. [Auer et al., 2002, §1–2](https://people.eecs.berkeley.edu/~russell/classes/cs294/s11/readings/Auer%2Bal%3A2002.pdf)는 이 문제와 UCB1의 후회 상한을 분석한다.

이는 **유저 장기 만족도를 자동으로 최대화한다는 보장이 아니다.** 클릭을 보상으로 정의하면 클릭을 최적화하는 정책이 된다. 오늘의 노출이 내일 사용자의 관심 상태까지 변화시키는 장기 순차 제어는 더 풍부한 모델링이 필요한 문제다.

## 3. 세 가지 대표 MAB 정책을 계산해 보기

아래 예시는 모두 같은 슬롯·같은 보상 정의·같은 관측 조건이라는 합성 데이터다. 클릭을 보상으로 수집했으며 모든 보상 관측이 완료되었다고 가정한다.

| 기사군 | 관측 노출 | 클릭 | 관측 CTR |
|---|---:|---:|---:|
| A 미국 기술주 | 1,000 | 120 | 12% |
| B 반도체 | 800 | 72 | 9% |
| C 홍콩 증시 | 20 | 3 | 15% |

C가 15%지만 표본이 작다. A와 비교하려면 관측 CTR뿐 아니라 불확실성도 고려해야 한다.

### 3.1 Epsilon-Greedy: 일정 확률로 탐색

확률 ε로 전체 후보 중 하나를 균등하게 선택하고, 1−ε는 현재 평균 보상이 가장 큰 후보를 선택한다.

예를 들어 ε=0.1, 후보 3개, C가 유일한 1위라면 C의 선택 확률은 0.9 + 0.1/3 = 약 93.33%, 다른 후보는 각각 약 3.33%다. 탐색에서도 C를 뽑을 수 있으므로 단순히 90%라고 기록하면 안 된다.

구현과 propensity 산출이 쉽지만 불확실성이 큰 행동과 이미 충분히 낮은 성과를 확인한 행동을 같은 확률로 탐색한다. 고정 ε는 정적 문제에서 불필요한 탐색을 지속할 수 있다.

### 3.2 UCB(Upper Confidence Bound): 불확실성까지 점수에 포함

UCB1은 각 행동을 먼저 한 번씩 선택하고 이후 아래 지표가 큰 행동을 선택한다. 총 완료된 선택 수 t, 후보 a의 선택 수 n(a), 평균 보상 μ̂(a)를 사용한다.

```text
UCB1(a) = μ̂(a) + √(2 × ln(t) / n(a))
         관측 평균 + 탐색 보너스
```

Auer et al. 논문의 Figure 1과 Theorem 1이 이 정의 및 유계·고정 보상 분포에서의 후회 상한의 근거다. 실무에서 계수 c를 조정한 변형은 기본 UCB1과 구분해야 한다.

t=1,820인 위 예시의 계산 결과는 다음과 같다.

| 기사군 | 평균 보상 | 탐색 보너스 | UCB1 |
|---|---:|---:|---:|
| A | 0.120 | 0.123 | 0.243 |
| B | 0.090 | 0.137 | 0.227 |
| C | 0.150 | 0.866 | 1.016 |

C의 탐색 보너스가 크다. 이 점수는 클릭 확률이 아니라 **행동 선택용 지표**이므로 1보다 커질 수 있다. 표본이 0이면 공식에 대입하지 않고 초기 탐색이나 안전한 prior를 별도로 설계한다.

실제 기사에서는 분포가 시간·유저·노출 위치에 따라 바뀐다. 고전적 UCB1의 이론 보장을 그대로 적용하지 않고 탐색 슬롯, freshness, 제한된 후보 집합과 지연 보상을 별도로 고려한다.

### 3.3 Thompson Sampling: 불확실성을 분포로 표현

Bernoulli 보상(0 또는 1)이고 클릭 확률 p를 모른다고 하자. 각 행동의 확률에 Beta(α, β) prior를 둔다. 성공 s회와 실패 f회를 관측하면 posterior는 Beta(α+s, β+f)다.

Beta(1, 1)을 prior로 뒀을 때:

| 기사군 | posterior | posterior 평균 |
|---|---|---:|
| A | Beta(121, 881) | 0.121 |
| B | Beta(73, 729) | 0.091 |
| C | Beta(4, 18) | 0.182 |

매 요청마다 각 posterior에서 값 하나를 뽑고 가장 큰 값의 행동을 선택한다. C는 평균도 높고 불확실성도 커서 상대적으로 다양한 값이 샘플링된다. 충분히 관측되면 분포가 좁아지고 잘 알려진 행동의 선택이 안정된다.

Beta(1, 1)은 설명용 prior일 뿐 신규 기사에 항상 적합한 것은 아니다. 도메인 평균과 가상 표본 크기 등으로 prior를 설계하되 실제 관측 횟수와 구분한다. [Russo et al., A Tutorial on Thompson Sampling (2017)](https://arxiv.org/abs/1707.02038)은 이 이진 보상 예제에서 복잡한 정보 공유 문제까지 다룬다.

### 3.4 Python으로 직접 확인하기

외부 라이브러리 없이 계산하는 교육용 구현이다. 실제 서빙에서는 eligible 후보와 확정 보상만 넣고 동시성 및 로깅을 별도로 처리한다.

```python
from math import log, sqrt
from random import Random

# arm -> (관측 완료된 노출, 클릭)
stats = {"A": (1000, 120), "B": (800, 72), "C": (20, 3)}
t = sum(n for n, s in stats.values())
ucb = {
    a: s / n + sqrt(2 * log(t) / n) if n else float("inf")
    for a, (n, s) in stats.items()
}
print({a: round(v, 3) for a, v in ucb.items()})
assert max(ucb, key=ucb.get) == "C"

rng = Random(42)
samples = {
    a: rng.betavariate(1 + s, 1 + n - s)
    for a, (n, s) in stats.items()
}
selected = max(samples, key=samples.get)
# 선택한 행동의 실제 보상 도착 후에만 해당 통계를 갱신한다.
```

UCB 출력: `{'A': 0.243, 'B': 0.227, 'C': 1.016}`. Thompson Sampling은 seed와 표본에 따라 결정이 달라질 수 있다.

| 정책 | 탐색 기준 | 주의점 |
|---|---|---|
| Epsilon-Greedy | 정해진 무작위 비율 | 비효율적 탐색 가능 |
| UCB1 | 평균과 표본 수 기반 보너스 | 고전 가정과 유효 후보 범위 확인 |
| Thompson Sampling | posterior 표본 | prior·보상 분포·확률 기록 설계 |

## 4. Contextual Bandit: 개인화를 어떻게 반영하는가?

예시의 일반 MAB는 사용자에 상관없이 기사 A의 평균 성과를 사용한다. 그러나 미국 주식에 관심 있는 사용자의 선호와 채권 중심 사용자의 선호는 다르다.

Contextual Bandit은 요청마다 사용자, 아이템, 현재 상황을 나타내는 Feature를 관측하고, 그 맥락에 맞는 행동을 선택한다. 선택 뒤에는 해당 행동의 보상만 관측한다.

```text
context x(user, item, request)
    → 각 행동의 기대 보상과 불확실성 산출
    → 행동 선택
    → 보상 관측
    → 모델 / 정책 상태 갱신
```

| 피처 종류 | 설명용 예시 |
|---|---|
| User | 최근 관심 카테고리, 유효 읽기 이력 |
| Item | 기사 주제, 콘텐츠 임베딩, 게시 후 경과 시간 |
| Cross | 유저 관심 벡터와 뉴스 벡터의 유사도 |
| Context | 세션 초반 여부, 언어, 서빙 위치 |

### 4.1 LinUCB의 동작

[Li et al., WWW 2010, §3](https://arxiv.org/abs/1003.0146)의 disjoint LinUCB는 행동 a별 선형 보상 모델을 둔다. d차원 피처 x, d×d 행렬 A(a), d차원 벡터 b(a)를 유지한다. A(a)는 단위행렬, b(a)는 0으로 초기화한다.

```text
θ(a) = A(a)^(-1) × b(a)

score(a) = xᵀ × θ(a)
         + α × √(xᵀ × A(a)^(-1) × x)

# 선택한 a의 보상 r 도착 후
A(a) ← A(a) + x × xᵀ
b(a) ← b(a) + r × x
```

첫 항은 해당 맥락에서의 예상 보상이고, 두 번째는 그 피처 방향에 대해 데이터가 얼마나 부족한지를 반영한다. 일반 UCB가 행동 전체의 선택 횟수로 불확실성을 추정한다면 LinUCB는 피처 공간에서 관측된 정보량을 활용한다.

선형 기대 보상 가정 및 정규화가 필요하며, 행동별 상태는 많은 신규 아이템이 등장하면 희소해진다. 기사마다 행렬을 만드는 대신 카테고리 단위 정책, 공유 피처 파라미터, hybrid LinUCB 등 정보를 공유하는 모델을 검토할 수 있다. 이는 콜드 스타트에 유용하지만 자동으로 제거하는 것은 아니다.

실무에서는 행렬 역을 매 요청마다 직접 구하기보다는 안정적인 선형 풀이 또는 사전에 갱신한 분해 상태를 고려한다. 행동 수 M, 피처 차원 d인 disjoint 설계는 행렬 상태만 대략 O(Md²) 공간이 필요하다.

## 5. MMR: 비슷한 결과만 나오는 문제

예측 CTR이 높은 기사 5개가 동일한 실적 발표를 다룬다면 Ranking Model이 정확해도 최종 피드는 정보 측면에서 비효율적일 수 있다.

Maximal Marginal Relevance는 검색 및 요약에서 문서 간 중복을 완화하고 주제 관련성을 유지하기 위해 제안됐다. [Carbonell & Goldstein, SIGIR 1998, §2](https://www.cs.cmu.edu/afs/cs/Web/People/jgc/publication/MMR_DiversityBased_Reranking_SIGIR_1998.pdf)에 정의된 기준을 추천에 적용할 수 있다.

### 5.1 한 항목씩 다시 고르는 방식

후보 집합을 C, 현재까지 선택한 목록을 S, 관련성 점수를 rel(d), 두 아이템 간 유사도를 sim(d,s)라 정의한다.

```text
다음 항목 = argmax (d ∈ C \ S):
    λ × rel(d) − (1 − λ) × max(sim(d, s) for s ∈ S)
```

첫 항목은 관련성 1위로 선택하는 관례를 사용한다. 이후 이전에 선택한 항목 중 가장 비슷한 것과의 유사도를 페널티로 적용한다. λ=1이면 관련성 정렬, λ가 0에 가까워질수록 다양성에 더 큰 비중을 둔다. λ=0에서 첫 항목은 별도로 정의해야 한다.

아래는 설명용 점수다. A, B, C, D는 이미 품질·권한·최신성 필터를 통과했다고 가정한다.

| ID | 기사 | 관련성 |
|---|---|---:|
| A | AI 기업 실적 발표 | 0.98 |
| B | 동일 기업 실적 재인용 | 0.95 |
| C | 반도체 공급망 변화 | 0.84 |
| D | 금리 전망 | 0.70 |

A가 먼저 선택됐다. λ=0.5일 때 두 번째 후보의 점수를 계산한다.

| 후보 | A와 유사도 | 관련성 항 | 중복 항 | MMR 점수 |
|---|---:|---:|---:|---:|
| B | 0.92 | 0.475 | 0.460 | 0.015 |
| C | 0.45 | 0.420 | 0.225 | 0.195 |
| D | 0.15 | 0.350 | 0.075 | 0.275 |

D가 두 번째로 선택된다. 이제 S={A,D}이고 B와 D의 유사도=0.20, C와 D=0.30이라면 B의 최대 유사도는 0.92, C는 0.45이므로 C가 세 번째다.

- 관련성 정렬: A → B → C
- MMR 정렬: A → D → C

이는 노출 선택 후 보상을 학습하는 MAB와 다르다. MMR 자체에는 반응 로그나 posterior 갱신이 필수 요소가 아니다.

### 5.2 영리한 다양화에는 유사도 설계가 필요하다

콘텐츠 임베딩의 cosine similarity는 하나의 방법일 뿐이다. 동일 원문 ID, 사건 클러스터, 종목·카테고리, 발행 시각 등도 유사도 또는 별도 제약으로 활용할 수 있다.

- CTR이 0.03~0.12이고 cosine similarity가 0~1이라면 같은 λ로 혼합해도 중복 항이 지배할 수 있다. 관련성 스케일을 보정한다.
- cosine은 일반적으로 -1~1이다. 음수 유사도가 의도치 않은 보너스가 되지 않도록 목적에 맞는 변환을 정의한다.
- 완전 중복 삭제나 특정 유형의 노출 금지는 MMR의 소프트 페널티보다 필터나 quota 같은 하드 제약이 적합할 수 있다.
- 같은 종목 뉴스라도 서로 다른 중요한 사건일 수 있다. 단순 종목 기준 중복 제거만으로는 부족하다.

### 5.3 Python 재정렬 예제

아래 구현은 후보 수 N, 최종 선택 수 K일 때 후보별 최대 유사도를 증분 갱신한다. 유사도 조회가 상수 시간인 합성 입력에서는 O(KN)이고, d차원 벡터 유사도를 매번 직접 계산한다면 O(KNd)다.

```python
rel = {"A": .98, "B": .95, "C": .84, "D": .70}
pairs = {("A", "B"): .92, ("A", "C"): .45,
         ("A", "D"): .15, ("B", "C"): .40,
         ("B", "D"): .20, ("C", "D"): .30}

def similarity(a, b):
    return pairs[tuple(sorted((a, b)))]

def mmr(rel, k, lam):
    remaining = set(rel)
    selected = []
    max_sim = {a: float("-inf") for a in remaining}
    for _ in range(min(k, len(rel))):
        if not selected:
            best = max(remaining, key=lambda a: (rel[a], a))
        else:
            best = max(remaining, key=lambda a:
                       (lam * rel[a] - (1 - lam) * max_sim[a], a))
        selected.append(best)
        remaining.remove(best)
        for a in remaining:
            max_sim[a] = max(max_sim[a], similarity(a, best))
    return selected

assert mmr(rel, 3, .5) == ["A", "D", "C"]
assert mmr(rel, 3, 1.) == ["A", "B", "C"]
```

대규모 후보 전체의 N×N similarity matrix를 만들기보다는 랭커 상위 N개와 방금 선택한 벡터의 유사도를 계산하는 방법이 있다. 예제의 결정적 tie-break를 운영에서도 명시하면 재현에 유리하다.

## 6. 공개 연구·기업 사례에서 배울 점

두 사례는 MAB가 신규 기사 노출 전용 정책이 아니라는 것을 보여준다. 아래는 공개 자료에 나타난 적용 범위이며, 특정 기업의 현재 내부 구현을 추정한 내용이 아니다.

| 공개 사례 | 행동(arm) | 맥락·관측 |
|---|---|---|
| Yahoo!, WWW 2010 | 뉴스 기사 선택 | 유저·기사 피처, 클릭 |
| Netflix, 2017 기술 글 | 동일 작품의 후보 이미지 선택 | 회원·작품·상황 피처, 유효 재생 |

**Yahoo!**: [논문](https://arxiv.org/abs/1003.0146)은 3,300만 건 이상의 기록된 트래픽 이벤트 분석에서 일반 Bandit 대비 Contextual Bandit의 클릭 수가 상대적으로 12.5% 증가했다고 보고했다. 논문의 기록된 트래픽을 사용한 오프라인 결과로, 다른 피드의 실제 온라인 CTR 상승을 보장하지 않는다. 초록 및 실험 절 Table 1의 disjoint LinUCB 비교 조건을 함께 읽어야 한다.

**Netflix**: [Artwork Personalization at Netflix](https://netflixtechblog.com/artwork-personalization-c589f074ad76)는 추천할 작품 자체가 아닌 작품을 대표하는 이미지 선택에 Contextual Bandit을 적용한 공개 사례다. 단순 시작 재생뿐 아니라 참여 품질을 고려한 라벨을 설계하고, 탐색 선택의 확률 정보를 기록해 오프라인 replay와 온라인 A/B를 비교했다. 공개 글은 유의미한 개선을 설명하지만 여기서 구체적인 상승률을 추정하지 않는다.

MMR의 원 논문은 문서 검색과 요약을 연구했다. 뉴스 추천 적용은 그 수식의 일반화이며 특정 기업이 MMR을 운영한다는 증거와는 다르다. [Google의 Re-ranking 가이드](https://developers.google.com/machine-learning/recommendation/dnn/re-ranking)는 다양성을 위해 후보 생성과 재정렬 모두에서 개입할 수 있다고 설명한다.

## 7. MAB와 MMR을 함께 사용하는 이유

### 7.1 한 가지 현실적인 서빙 설계

가상의 뉴스 피드에서 10개를 반환한다고 하자. 전체 10개를 매번 무작위 탐색하는 대신 검증된 추천 목록과 탐색 위치를 구분할 수 있다.

1. Retrieval은 개인화, 인기, 최신 기사 등 여러 소스의 후보를 모은다.
2. 필터는 조회 가능 여부, 만료, 노출 정책 및 완전 중복을 검사한다.
3. Ranking Model은 유효 읽기 확률 등을 추정한다.
4. MMR은 9개 일반 슬롯을 구성한다.
5. 일반 슬롯에 이미 포함된 결과 및 중복·안전 제약을 반영한 후보 집합에서 Bandit이 미리 정한 1개 탐색 슬롯(예: 다섯 번째 위치)을 선택한다.
6. 결과를 실제 노출하고, 탐색 슬롯의 위치·선택 확률·행동·보상을 기록한다. 제약을 만족하는 탐색 후보가 없으면 일반 목록으로 채운다.

9:1과 슬롯 위치는 설명용 가정이다. 사용자 및 서비스 영향, 후보 규모, 데이터량에 따라 조정한다. 탐색이 항상 10%라는 뜻은 아니다.

MMR을 정책 이후 적용하는 설계도 가능하지만, 선택한 탐색 기사가 삭제·대체되면 최초 선택을 보상 대상으로 삼을 수 없다. 최종 노출과 정책 확률이 일치하도록 하거나 전체 변환을 포함한 정책을 정의해야 한다.

### 7.2 Bandit의 action을 어떻게 정할까?

| 행동 단위 | 장점 | 한계 |
|---|---|---|
| 기사 ID | 명확한 실제 선택 | 수명이 짧아 상태 희소·폭증 |
| 카테고리 | 새 기사에도 경험 공유 | 카테고리 안의 품질 차이 손실 |
| 추천 전략 | 비교적 적은 행동 수 | 전략 내부 효과와 개별 기사 효과 분리 어려움 |
| 목록 전체(slate) | 목록·위치 상호작용 표현 | 가능한 조합 폭증, 로그 확률과 평가 복잡 |

한 행동에 보상 하나인 기본 MAB를 10개 추천 전체에 독립 적용하면 위치 편향, 상호작용 및 경쟁 효과를 놓칠 수 있다. 처음에는 지정 탐색 슬롯이나 전략 단위로 문제를 작게 정의하고, 이후 slate bandit·semi-bandit 등 적절한 모델을 검토한다.

## 8. 데이터 엔지니어링 관점: 무엇을 저장하고 계산해야 하나?

모델을 선택하는 것만으로 동작하는 시스템이 되지 않는다. 확정 노출과 보상의 귀속, 정책 상태의 최신성, 실험 재현성이 필요하다.

### 8.1 요청·실제 노출·보상을 분리한다

아래는 합성 설계 스키마이며 특정 제품의 표준이 아니다.

| 이벤트 | 핵심 필드 |
|---|---|
| Decision | decision_id, request_id, policy_version, arm, eligible candidate set 또는 재현 가능한 참조, propensity, position, feature snapshot/revision |
| Impression | impression_id, decision_id, item_id, actual_position, impressed_at |
| Reward | event_id, impression_id, reward_type, value, occurred_at, received_at |
| Policy state | arm_key, success, failure, state_revision, watermark, model_version |

서버가 반환한 기사와 사용자가 실제 화면에서 본 기사는 다르다. 응답에 포함됐지만 스크롤하지 않은 기사를 무조건 0으로 집계하지 않는다. Decision과 Impression을 분리하고 노출의 기준(viewability 등)을 계약으로 정한다.

Reward는 클릭뿐 아니라 읽기 시간이나 저장, 숨김 등 목적에 따라 정의한다. 여러 지표의 결합 보상이 0 또는 1이 아니라면 Beta-Bernoulli 보상 모델을 그대로 적용할 수 없다. UCB1은 이진 보상에 제한되지는 않지만 보상 범위 [0,1]과 고정 분포 등 전제를 확인해야 한다. 보상 정의와 관측 시간창에 버전을 둔다.

### 8.2 스트리밍과 온라인 상태

예시 구성:

- Kafka로 decision, impression, reward 이벤트를 수집한다.
- Flink에서 이벤트 ID를 중복 제거하고 impression ID 기반으로 귀속한다. 관측 시간창을 지나야 미클릭 보상을 확정하며 늦게 온 클릭을 어떻게 정정할지 계약한다.
- Stream aggregation은 행동별 성공·실패 또는 모델의 충분통계를 갱신한다.
- Redis 같은 저지연 저장소 또는 전용 모델 서버에서 버전이 명시된 정책 상태를 조회한다.
- Iceberg 같은 오프라인 저장소에는 원본 이벤트, 결정 및 갱신 이력을 보존하고 ClickHouse 등의 OLAP에서 품질을 분석할 수 있다.

위 제품 조합은 제안 예시다. 상태를 Feature Store의 일반 피처로 노출할지 별도 정책 저장소에서 관리할지는 업데이트 원자성, 응답 지연, 운영 책임을 기준으로 결정한다.

예를 들어 Beta-Bernoulli의 저장 상태에서 α와 β는 동일한 revision으로 읽어야 한다. 중복 클릭을 두 번 성공 집계하지 말고 키 단위 원자적 갱신 또는 멱등 스냅샷을 사용한다. 스트림 엔진의 checkpoint만으로 외부 저장소에 대한 end-to-end exactly-once가 보장되는 것은 아니다.

### 8.3 피처의 시점과 정책 상태를 재현한다

Contextual Bandit의 보상 갱신에는 노출 당시 정책이 사용한 x가 필요하다. 클릭 시점 최신 피처로 대체하면 실제 결정 시점에 볼 수 없던 데이터가 유입될 수 있다.

정책 버전, 피처 리비전, 이벤트 발생·가용 시각, 후보 집합을 남기고 PIT(Point-in-Time) 정합성을 맞춘다. 실제 입력을 되살릴 수 없다면 상세 feature snapshot을 제한된 보존 정책과 함께 기록한다.

관련 학습: [Airbnb Chronon: 추천 임베딩 실시간 갱신]({{ '/notes/airbnb-chronon-realtime-recommender/' | relative_url }}) · [DoorDash: 행동 시퀀스 서빙]({{ '/notes/doordash-sequence-feature-serving/' | relative_url }}).

### 8.4 시간에 따라 바뀌는 보상과 장애 처리

뉴스는 짧은 시간에 관심이 급증하고 빠르게 만료된다. 과거 전체 통계가 오늘의 선호도를 대표하지 않을 수 있다.

- 윈도우, 시간 감쇠 또는 재초기화 등으로 변화에 적응한다. 각 변형의 불확실성과 회복 속도를 별도로 검증한다.
- 신규 아이템용 prior와 최소 탐색량을 정하되 실제 노출과 구별한다.
- 정책 상태가 stale하거나 조회 장애라면 검증된 랭커/재정렬로 fallback한다. fallback 버전 및 이유도 로그에 남긴다.
- MMR은 후보 수와 벡터 크기 상한을 두고, 유사도 실패 시 안전한 중복 제거로 대체한다.

## 9. 평가: 추천 결과가 정말 좋아졌는지 확인하기

추천 결과의 오프라인 NDCG만 높아도 신규 콘텐츠의 탐색 품질 또는 실제 목록의 다양성이 보장되지는 않는다.

| 대상 | 지표 예시 |
|---|---|
| 보상 | 유효 읽기율·클릭률·누적 보상 |
| 탐색 | 신규 기사 도달률·노출 분포·보상 관측 지연 |
| 다양성 | 동일 사건 중복률·카테고리 coverage·목록 내부 평균 비유사도 |
| 품질 가드레일 | 숨김률·신고율·사용자 이탈·응답 p95/p99 |
| 데이터 | 미귀속 보상률·중복 이벤트율·상태 freshness·propensity 누락률 |

목록 내부 평균 비유사도(ILD)는 K>1인 목록에서 모든 순서 없는 아이템 쌍의 (1−sim)을 평균낸 값으로 정의할 수 있다. 유사도 범위와 벡터 버전을 동일하게 유지해야 비교가 가능하다. 다양성만 최대화하면 관련 없는 기사를 보여줄 위험이 있으므로 관련성 지표와 함께 본다.

### 9.1 왜 선택 확률을 남기는가?

기존 정책이 A만 보여주었다면 B의 클릭 여부는 알 수 없다. 일반적인 지도 학습 방식의 오프라인 테스트만으로 새로운 정책의 반응을 평가하기 어려운 이유다. 이를 counterfactual 평가 문제라고 한다.

[Li et al., 2010, Unbiased Offline Evaluation](https://arxiv.org/abs/1003.5956)은 무작위 트래픽 로그에서 새 정책과 동일한 선택을 한 사례를 활용하는 replay 방식을 다룬다. [Swaminathan & Joachims, ICML 2015](https://proceedings.mlr.press/v37/swaminathan15.html)는 기록된 선택 확률로 편향을 다루는 학습 방법을 연구한다.

한 번에 행동 하나를 고르는 경우, 기록 정책의 확률 p(a ∣ x), 평가 정책의 확률 π(a ∣ x), 관측 보상 r에 대해 IPS(Inverse Propensity Scoring)의 표본 평균은 다음과 같다.

```text
V_hat(π) = (1 / n) × Σ [π(a_i | x_i) / p(a_i | x_i)] × r_i
```

예를 들어 새 정책이 항상 B를 고르고 기록 정책이 A/B를 균등하게 배정한 4개 요청의 합성 로그:

| 행동 | p | 보상 | IPS 항 |
|---|---:|---:|---:|
| A | .5 | 1 | 0 |
| B | .5 | 1 | 2 |
| A | .5 | 0 | 0 |
| B | .5 | 0 | 0 |

추정 평균은 2/4=0.5다. B를 노출한 2건에서 한 번 성공한 것과 같은 값이지만 이 작은 예시는 정확한 성능 보장과 무관하다.

필요 조건은 평가 정책이 고를 수 있는 행동에 기록 정책도 양의 확률을 부여하는 support(overlap), 올바른 선택 확률, 동일한 보상 의미 및 적절한 귀속 등이다. 작은 propensity는 큰 가중치와 높은 분산을 만든다. 결정적 UCB/랭킹 정책만으로 쌓은 데이터는 다른 선택에 대한 support가 부족할 수 있다.

Thompson Sampling에서 어떤 행동이 선택될 확률은 그 posterior에서 최대 표본이 될 확률이지, 샘플링된 클릭률 값 자체가 아니다. 기록된 확률 산출 방법과 정확도를 명시한다. 목록 전체의 선택 확률을 단일 슬롯 확률처럼 취급해서도 안 된다.

### 9.2 단계적으로 실험한다

1. 현재 로그에서 노출·보상 귀속, 후보 제약, 선택 확률을 검증한다.
2. 합성 환경에서 보상 분포·지연·신규 행동 유입을 바꿔 정책의 탐색과 누적 보상을 비교한다.
3. 충분한 support를 가진 로그로 오프라인 replay/IPS를 수행하고 추정 분산을 확인한다.
4. Shadow에서 후보·지연·실패를 점검한다. 노출하지 않았다면 실제 신규 정책의 보상을 관측한 것은 아니다.
5. 안전한 트래픽에서 정해진 가드레일과 모니터링 하에 A/B 실험 또는 제한된 탐색을 운영한다. MAB처럼 적응적으로 배분되는 실험의 분석은 고정 A/B와 같은 가정으로 처리하지 않는다.
6. MMR의 λ와 탐색량을 따로 변경해 효과를 분리한다. 문제가 발생하면 이전 정책으로 되돌릴 수 있는 버전을 유지한다.

## 10. 복습하고 다음 무엇을 실험할까?

- 신규 기사가 후보 생성 단계에서 누락되면 MAB가 해결할 수 없는 이유는 무엇인가?
- 1,000회 관측된 A와 20회 관측된 C의 평균만 비교하는 것과 UCB의 차이는 무엇인가?
- Beta prior가 동일해도 성공·실패 관측 수에 따라 행동 선택이 왜 달라지는가?
- Contextual Bandit이 일반 MAB보다 개인화에 유리한 이유와 상태 비용은 무엇인가?
- MMR의 λ를 낮추면 무조건 좋은가? 왜 유사도 스케일과 최소 관련성 제약이 필요한가?
- 랭커 응답과 실제 노출, 클릭 시점의 피처와 결정 시점의 피처를 분리해야 하는 이유는?
- MMR이 Bandit의 선택을 바꾸면 propensity 및 보상 귀속은 어떻게 해야 하는가?

**다음 실험 제안:** 실제 평균 보상을 A=0.12, B=0.09, C=0.18로 정한 합성 환경을 만들고 1,000번의 반복 선택에서 greedy, ε-greedy, UCB1, Thompson Sampling의 누적 보상/후회를 여러 seed로 비교한다. 별도로 동일한 후보 점수에 λ=0.3/0.5/0.8/1을 적용해 목록 중복률과 관련성 평균을 비교한다. 이 실험은 제안이며 실서비스 성능을 측정한 결과가 아니다.

## 참고 자료와 읽는 순서

아래 공개 원문 및 공식 가이드는 2027-01-02 확인했다. 본문 예제는 합성 데이터와 자체 계산이고 회사 내부 기술이나 실험 수치가 아니다.

| 자료 | 우선 읽을 위치·확인 목적 |
|---|---|
| [Auer, Cesa-Bianchi, Fischer (2002), Finite-time Analysis of the Multiarmed Bandit Problem](https://people.eecs.berkeley.edu/~russell/classes/cs294/s11/readings/Auer%2Bal%3A2002.pdf) | §1–2, Figure 1, Theorem 1: regret와 UCB1 가정 |
| [Russo et al. (2017), A Tutorial on Thompson Sampling](https://arxiv.org/abs/1707.02038) | §2–3, Algorithm 3.2: Bernoulli bandit과 posterior sampling |
| [Li, Chu, Langford, Schapire (2010), A Contextual-Bandit Approach to Personalized News Article Recommendation](https://arxiv.org/abs/1003.0146) | §3, 실험: LinUCB 및 Yahoo! 뉴스 추천 |
| [Carbonell & Goldstein (1998), The Use of MMR, Diversity-Based Reranking for Reordering Documents and Producing Summaries](https://www.cs.cmu.edu/afs/cs/Web/People/jgc/publication/MMR_DiversityBased_Reranking_SIGIR_1998.pdf) | §2: MMR 원형 수식과 관련성·신규성의 균형 |
| [Netflix Technology Blog (2017), Artwork Personalization at Netflix](https://netflixtechblog.com/artwork-personalization-c589f074ad76) | Online Learning, Model training, Performance evaluation: 탐색 로깅과 적용 사례 |
| [Li et al. (2010), Unbiased Offline Evaluation of Contextual-bandit-based News Article Recommendation Algorithms](https://arxiv.org/abs/1003.5956) | Replay 평가 및 무작위 로그 전제 |
| [Swaminathan & Joachims (2015), Counterfactual Risk Minimization](https://proceedings.mlr.press/v37/swaminathan15.html) | Propensity weighting 및 분산 고려 |
| [Google for Developers, Recommendation systems overview](https://developers.google.com/machine-learning/recommendation/overview/types) 및 [Re-ranking](https://developers.google.com/machine-learning/recommendation/dnn/re-ranking) | 추천 단계의 역할, freshness·diversity 고려 |

**핵심 결론:** MAB는 무엇을 더 탐색하고 학습할지를 결정하고, MMR은 지금 제공할 목록에서 중복을 완화한다. Feature Store와 이벤트 파이프라인은 두 알고리즘이 신뢰할 수 있는 시점의 입력과 반응 데이터를 사용할 수 있도록 뒷받침한다.
