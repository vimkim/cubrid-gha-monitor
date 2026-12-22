# CUBRID GHA Monitor는 어떻게 동작하나 {#gha-monitor}

`http://192.168.4.2:8765/`은 `CUBRID/cubrid` 저장소의 `gha-ci.yml` 활성 실행과 최근 완료 실행을 모아 러너 풀별 대기열과 FIFO 완료 예상 시각을 보여 준다. 백그라운드 폴링 스레드가 GitHub API를 5분마다 수집하고, HTTP 서버는 메모리에 있는 최신 스냅샷만 읽어 응답한다.

- 서버는 `gh auth token`으로 얻은 토큰으로 `api.github.com`과 keep-alive HTTPS 통신을 하며, `ETag`(`If-None-Match`)로 변경 없는 요청의 한도 소모를 줄인다.[](source:github)
- 경량 REST API(`/api/queue`, `/api/pools`, `/api/prs/{pr}`, `/api/runs/{run_id}`)와 `/skill/SKILL.md`는 캐시된 스냅샷을 재사용하므로 팀원이 호출해도 추가 GitHub API 요청을 만들지 않는다.[](source:api)
- 브라우저와 에이전트에는 GitHub 토큰이 전달되지 않는다. 읽기 전용 GET API에는 `Access-Control-Allow-Origin: *` 헤더를 붙인다.[](source:server)

@answer scope="dev2 · 192.168.4.2:8765 · 2026-12-22 기준"
@meta locale=ko
@source server title="monitor/server.py" path=monitor/server.py
@source api title="monitor/api.py" path=monitor/api.py
@source github title="monitor/github.py" path=monitor/github.py
@source capacities title="monitor/capacities.py" path=monitor/capacities.py
@source model title="monitor/model.py" path=monitor/model.py
@source fifo title="monitor/fifo.py" path=monitor/fifo.py
@source history title="monitor/history.py" path=monitor/history.py
@source observations title="monitor/observations.py" path=monitor/observations.py
@source openapi title="docs/openapi.json" path=docs/openapi.json
@source skill title="skills/cubrid-gha-monitor/SKILL.md" path=skills/cubrid-gha-monitor/SKILL.md
@source unit title="systemd/cubrid-gha-monitor.service" path=systemd/cubrid-gha-monitor.service

## 무엇이 무엇을 부르나? {#components}

@architecture id=monitor-map title="CUBRID GHA Monitor 구성"
| browser | 팀 브라우저 | frontend |
| agent | 팀원 에이전트 / curl | external |
| server | HTTP 서버 :8765 | backend |
| cache | SnapshotCache | backend |
| poller | GitHub 수집기 | backend |
| model | 풀 · FIFO 모델 | backend |
| sqlite | observations.sqlite3 | database |
| github | api.github.com | external |
| browser > server | HTML, /api/snapshot | emphasis |
| agent > server | /api/prs/{pr}, /skill/SKILL.md | |
| server > cache | 스냅샷 읽기, 갱신 깨우기 | |
| cache > poller | 5분 주기 또는 수동 실행 | |
| poller > github | ETag 조건부 GET | |
| poller > sqlite | 원본 관측 저장 | |
| poller > model | 풀 · FIFO 시뮬레이션 | |

@steps id=map-steps
| s1 | 팀 브라우저 | `/`에서 러너 풀과 실행 목록을, `/queue`에서 FIFO 완료 예상을, `/history`에서 5일 완료 이력을, `/skill`에서 에이전트 스킬 설치 안내를 연다. | monitor-map | browser |
| s2 | 팀원 에이전트 / curl | `/skill/SKILL.md`를 읽고 `/api/prs/{pr}`, `/api/queue`, `/api/pools`로 PR 완료 예상과 대기 순번을 조회한다. | monitor-map | agent |
| s3 | HTTP 서버 :8765 | `ThreadingHTTPServer`가 정적 페이지, 경량 JSON API, `/openapi.json`, `/api-docs`, `/architecture`를 서빙한다. `Host` 헤더 화이트리스트를 검사한다. | monitor-map | server |
| s4 | SnapshotCache | 메모리 스냅샷, 오류 상태, 다음 갱신 시각을 보관한다. `POST /api/refresh`는 15초 쿨다운이 지나면 폴링 스레드를 즉시 깨운다. | monitor-map | cache |
| s5 | GitHub 수집기 | 활성 상태 5종을 병렬 조회하고 완료 시도의 작업 목록을 재사용한다. 403/429 한도 초과 시 초기화 시각까지 대기한다. | monitor-map | poller |
| s6 | observations.sqlite3 | `~/.cache/cubrid-gha-monitor/observations.sqlite3`에 완전한 스냅샷 1건을 보관해 재시작 직후 빈 화면을 막는다. | monitor-map | sqlite |
| s7 | 풀 · FIFO 모델 | 최근 14일 성공 작업 시간으로 러너 풀별 시작 예상과 전체 대기열 FIFO 완료 예상을 계산한다. | monitor-map | model |

## 수집과 예측은 어떻게 도나? {#pipeline}

@sequence id=refresh-flow title="수집 및 API 조회 흐름"
| actor poller | 수집 스레드 | backend |
| actor gh | api.github.com | external |
| actor model | 풀 · FIFO 모델 | backend |
| actor server | HTTP 서버 | backend |
| actor client | 브라우저 / 에이전트 | external |
| poller | gh | 활성 · 완료 실행 조회 (ETag) |
| gh | poller | 200 또는 304 Not Modified | return |
| poller | model | 14일 이력으로 10·50·90% 시뮬레이션 | emphasis |
| model | server | SnapshotCache 갱신 | return |
| client | server | GET /api/prs/{pr} 또는 /api/queue |
| server | client | safe_snapshot 필터링 후 JSON 응답 | return |

@steps id=flow-steps
| f1 | 수집 스레드 | 서버 시작 시 SQLite 캐시가 있으면 활성 실행만 먼저 빠르게 수집한 뒤, 다음 주기(1초 후)에 최근 완료 100건을 보충한다. | refresh-flow | poller |
| f2 | 풀 · FIFO 모델 | `plan`이 아직 끝나지 않은 실행은 `shell` 포함 완료 실행 중 가장 흔한 작업 구성을 가정(`assumed_shape: true`)해 시뮬레이션한다. | refresh-flow | model |
| f3 | HTTP 서버 | 응답 직전 `safe_snapshot`이 갱신 실패, 수집 불완전, 또는 `max(180, 2 * interval + 60)`초 초과 시 모든 예측 윈도우를 `unknown`으로 가린다. | refresh-flow | server |

## HTTP 엔드포인트는 어디에 있나? {#endpoints}

| 경로 | 메서드 | 용도 |
| --- | --- | --- |
| `/`, `/queue`, `/history`, `/skill` | `GET` | 대시보드 웹 페이지와 Agent Skill 안내 페이지 |
| `/healthz` | `GET` | 서버 상태, 스냅샷 적재 여부, stale 여부 |
| `/api/queue` | `GET` | 활성 FIFO 대기열과 완료 예상(`pr`, `author`, `cbrd`, `run_id`, `status` 필터) |
| `/api/pools` | `GET` | `build`, `general`, `light` 풀별 실행·대기 수와 유형별 내역 |
| `/api/prs/{pr}` | `GET` | 특정 PR의 활성 실행(FIFO 포함)과 최근 완료 실행 |
| `/api/runs/{run_id}` | `GET` | 특정 워크플로우 실행 상세와 작업 목록 |
| `/api/snapshot`, `/api/history` | `GET` | 전체 스냅샷과 5일간 내 PR 완료 이력 |
| `/api/refresh`, `/api/history/refresh` | `POST` | 백그라운드 수집 즉시 깨우기(15초 쿨다운) |
| `/openapi.json`, `/api-docs` | `GET` | OpenAPI 3.1 스펙과 Scalar API 문서 |
| `/skill/SKILL.md`, `/architecture` | `GET` | 에이전트 스킬 원본(`?download=1` 첨부 지원)과 이 문서 |

모든 JSON 스키마와 파라미터 규칙은 `/api-docs`와 `docs/openapi.json`에 정의되어 있다.[](source:openapi)

## 서비스는 어떻게 운영되나? {#operations}

| 항목 | 설정 |
| --- | --- |
| systemd 유닛 | `cubrid-gha-monitor.service` (`Type=notify`, `KillSignal=SIGINT`, 실패 5초 뒤 재시작)[](source:unit) |
| 바인딩과 Host 검사 | `service.env`에서 `MONITOR_HOST=192.168.4.2`, `MONITOR_ALLOWED_HOSTS=dev2.baboon-rudd.ts.net` 설정 |
| 기본 풀 용량 assumption | `build=10`, `general=450`, `light=16` (2026-12-22 기준 설정 상한). 수동 지정이 없으면 하루 1회 ETag 조건부 GET으로 `CUBRID/qatools-internal` `runner.yml`을 자동 동기화하고, `running > capacity` 관측 시 1시간 쿨다운으로 재확인하며 결과를 `observations.sqlite3`에 저장한다(`--no-auto-capacity` / `MONITOR_AUTO_CAPACITY=0`으로 비활성화 가능).[](source:capacities) |
| 자동 업데이트 | `daily-update-cubrid-dev2`가 매일 pull 후 `just sync` 실행 |

@callout level=warning title="FIFO 시뮬레이션의 한계"
| GitHub Actions는 실행 순서를 엄격한 FIFO로 보장하지 않는다. 취소, 실패, 재실행, 새 PR 트리거, 다른 저장소의 러너 점유, 러너 장애는 모델에 포함되지 않는다. |
| 개별 테스트케이스의 flaky 여부나 실패 원인 진단은 이 서버가 아니라 CUBRID TC Health(`http://192.168.4.2:8772/`)가 담당한다. |

## 변경 후 확인할 것 {#checklist}

- [ ] `just test`가 단위 테스트를 모두 통과하고 `PUBLIC_API_ROUTES`와 `docs/openapi.json` 일치 검사에 성공한다.
- [ ] `just smoke`가 라이트/다크/390px 모바일에서 오류 없이 통과한다.
- [ ] 이 문서를 고쳤으면 `just docs`로 `docs/architecture.html`을 다시 빌드해 함께 커밋한다.
- [ ] 배포 후 `just sync`로 서비스를 재시작하고 `http://192.168.4.2:8765/healthz`가 200을 돌려준다.
