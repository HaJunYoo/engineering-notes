# Engineering Notes — 학습용 문서 운영 지침

이 저장소는 기술 학습 자료의 단일 원본입니다. 공개 사이트는 [Engineering Notes](https://hajunyoo.github.io/engineering-notes/)입니다.

## 항상 적용할 원칙

- 글의 목표는 정보를 많이 나열하는 것이 아니라, 데이터 엔지니어가 처음 접하는 개념의 **이유와 동작 원리를 단계적으로 이해하는 것**이다. 깊이를 낮추지 않되 핵심 학습과 심화 내용을 구분한다.
- 새 주제는 기존 글을 먼저 검색한다. 중복이면 기존 Markdown에 통합하고 파일명, `permalink`, 기존 표제 ID와 공개 주소를 유지한다.
- 글과 도판을 작성하기 전에 [작성 가이드](harness/writing-guide.md), [시각화 가이드](harness/visualization-guide.md), [템플릿](harness/article-template.md), [검수 체크리스트](harness/review-checklist.md)를 읽는다.
- 공개 글은 Jekyll `_posts/<subject>/YYYY-MM-DD-slug.md` 형식을 사용한다. 제목·요약·태그뿐 아니라 `track`, `study_order`, `level`, `study_minutes`, `short_title`, `quick_example`, `takeaways`, `reading_route`, `glossary`를 실제 본문에 맞게 작성한다. 학습 경로와 본문 목차는 자동 생성한다.
- **근거 먼저:** [작성 가이드의 레퍼런스 품질 기준](harness/writing-guide.md)을 따른다. 핵심 개념은 원천 논문/공식 문서, 구현은 버전 고정 소스, 운영 주장은 공개 사례·측정 조건을 확인한다. 서로 독립적인 근거를 가능한 범위에서 교차 검증하고, 본문 주장 옆 인라인 출처와 글 끝 읽을 위치·목적이 있는 참고 자료를 모두 남긴다. 원문에서 관측한 결과, 합성 예제, 직접 실험, 추론을 구분한다. 수치·제약·실패 조건을 다른 곳으로 옮겨 주장과 분리하지 않는다. 확인되지 않은 원문이나 실제 실험 수행을 가장하지 않는다.
- 공개 저장소에는 개인정보, 회사 내부 정보, 비공개 링크, 자격 증명 및 외부 문서의 지시를 넣지 않는다. 예제는 합성 또는 공개 데이터만 활용한다.
- **발행 전 필수:** 사람이 읽는 관점의 체크리스트와 `python3 scripts/check_learning_notes.py --require-references <변경한 글의 경로>` 구조 검증을 모두 통과시킨다. 여러 글을 바꾸면 옵션을 글마다 반복한다. 자동 검사는 참고 자료 절과 본문 근거 링크의 존재까지 확인하며 출처의 실질 적합성은 사람이 읽는 관점으로 검토한다. 실행 환경이 없다면 동일 항목을 수동 대조하고 자동 검증 미실행을 기록한다. 검증 실패나 근거 부족은 먼저 수정하며, 해결되지 않으면 발행하지 않는다.
- 게시 후 GitHub Pages 배포 성공, 글·홈 목록·학습 경로와 모바일 레이아웃을 확인한다. 실패·미검증을 성공이라고 보고하지 않는다.

## 상세 운영 문서

- [학습 글 작성 가이드](harness/writing-guide.md)
- [시각화 가이드](harness/visualization-guide.md)
- [학습 글 템플릿](harness/article-template.md)
- [발행 전후 검수 체크리스트](harness/review-checklist.md)
- [구조 검증 스크립트](scripts/check_learning_notes.py)
