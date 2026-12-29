<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./assets/readme/hero-light.svg">
    <img src="./assets/readme/hero-light.svg" width="100%" alt="cubrid-gha-monitor: CUBRID CI 대기열 및 완료 예상 대시보드">
  </picture>
</p>

<p align="center"><a href="./README.md">English</a> · <strong>한국어</strong></p>

`cubrid-gha-monitor`는 `CUBRID/cubrid`의 `gha-ci.yml` 활성 실행과 ARC 러너 풀 대기열을 웹 대시보드, 터미널 CLI, 읽기 전용 JSON API로 보여 주는 도구입니다. 시작과 완료 시각은 최근 완료된 작업 소요 시간을 바탕으로 계산한 조건부 FIFO 추정치입니다.

## 동작 방식

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/how-it-works-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./assets/readme/how-it-works-light.svg">
    <img src="./assets/readme/how-it-works-light.svg" width="100%" alt="웹 대시보드, 에이전트, CLI, HTTP 서버, SnapshotCache, GitHub 수집기, FIFO 모델, CapacitySync, GitHub API, SQLite 저장소로 구성된 cubrid-gha-monitor 아키텍처">
  </picture>
</p>

GitHub API(`api.github.com`) 호출은 `gh auth token`을 가진 서버에서만 수행합니다. 브라우저와 에이전트에는 인증 정보가 전달되지 않습니다. 백그라운드 폴링 스레드가 `ETag` 조건부 요청으로 활성 실행과 완료 이력을 수집하고, 재시작 직후 바로 화면을 띄울 수 있도록 `~/.cache/cubrid-gha-monitor/observations.sqlite3`에 최신 스냅샷을 저장한 뒤 14일 이력 기반 풀·FIFO 시뮬레이션을 돌립니다. HTTP 핸들러는 `safe_snapshot`을 거쳐 응답하며 데이터가 오래되거나 불완전하거나 갱신에 실패하면 예측 윈도우를 `unknown`으로 바꿉니다.

서비스가 직접 서빙하는 인터랙티브 구조 문서는 `/architecture`(`just docs`로 `docs/architecture.archify.md`에서 빌드)에서 볼 수 있고, 요약 기준은 [docs/architecture.md](docs/architecture.md)에 있습니다.

## 빠른 시작

Python 3.11 이상과 인증된 GitHub CLI(`gh`)가 필요합니다.

```sh
just serve
```

GitHub 연동 없이 내장 예시 데이터를 보거나 레시피를 대화형으로 고를 수도 있습니다.

```sh
just demo
just --choose
```

`just serve`는 기본으로 `0.0.0.0:8765`에 바인딩합니다. 루프백 전용은 `HOST=127.0.0.1 just serve` 또는 `just serve --host 127.0.0.1`, 모든 IPv4 인터페이스는 `just serve-for-all`, Dev2(`192.168.4.2:8765`)는 `just serve-dev2`를 씁니다. 원격 서버라면 로컬에서 `ssh -L 8765:127.0.0.1:8765 <server>`로 포트를 전달합니다.

## 사용법 및 설정

### 대시보드 화면

- **진행 현황 (`/`)**: 진행 중인 CI, 실행 중인 작업, 러너 대기 작업 수와 각 수의 뜻, CI별 표, 러너 풀(`cubrid-arc-build`, `cubrid-arc`, `cubrid-arc-light`) 표, 최근 완료 CI 표를 보여 줍니다. 풀이나 작업 종류를 누르면 해당 작업이 남은 활성 CI만 걸러서 보여 줍니다. 상태는 `시작 전`(실행된 작업 없음), `실행 중`(작업 하나 이상 실행 중), `다음 작업 대기`(끝난 작업은 있으나 현재 실행 중인 작업 없음) 세 가지입니다.
- **완료 예상 (`/queue`)**: 진행 중인 모든 CI가 FIFO 순서로 러너를 받는다고 가정하고 남은 작업을 시뮬레이션해 완료 예상 시각을 표시합니다. 기본으로 내 PR만 보이며 열 제목을 눌러 정렬합니다. 진행 현황 표의 완료 예상도 같은 계산을 씁니다.
- **최근 완료 (`/history`)**: 최근 1일·3일·5일 동안 `gha-ci`가 끝난 내 PR을 최근 완료 순으로 보여 줍니다. 기간 안 마지막 실행 결과·완료 시각·소요 시간, 실패한 shard, PR 상태(열림·초안·머지됨·닫힘)를 표시합니다. 스킵된 실행은 빼고 취소된 실행은 옵션을 켰을 때만 보여 줍니다. 이 탭은 최근 6일(UTC)을 별도로 수집하며 열어 둔 동안에만 10분마다 다시 가져옵니다(첫 수집은 약 30초).
- **에이전트 스킬 (`/skill`)**: Claude Code, Codex, Antigravity용 `SKILL.md` 설치 안내와 `curl` 예시를 제공합니다.

### 수집, 캐시, 러너 풀 용량

- 기본 자동 갱신 주기는 `300`초(`--interval 300`, 30~3600초 설정 가능)입니다. 같은 완료 시도의 작업 상세는 재사용하고 스킵된 gate-only 완료 실행은 건너뛰며 `ETag`(`304 Not Modified`)로 API 호출량을 줄입니다.
- 캐시 파일은 `~/.cache/cubrid-gha-monitor/observations.sqlite3`에 저장하며 `XDG_CACHE_HOME`을 설정하면 그 경로를 따릅니다.
- 기본 용량은 `build=10`, `general=450`, `light=16`(2026-12-22 기준 설정값, CUBRIDQA-1789)입니다. `--*-capacity`나 `MONITOR_*_CAPACITY`로 직접 지정하지 않은 풀은 하루 한 번 조건부 GET으로 `CUBRID/qatools-internal`의 `test-infra/inventory/production/group_vars/arc/runner.yml`을 읽어 동기화하고, `running > capacity`가 관측되면 1시간 쿨다운으로 일찍 재확인합니다. 끄려면 `--no-auto-capacity` 또는 `MONITOR_AUTO_CAPACITY=0`을 씁니다. 용량 `0`은 미확인으로 취급합니다.
- 전체 옵션은 `python3 -m monitor.server --help`로 확인합니다.

### 백그라운드 실행 (Linux systemd --user)

- `just up`: `http://127.0.0.1:8765`로 시작
- `just up-dev2`: `http://192.168.4.2:8765`로 시작
- `just up-for-all`: 모든 IPv4 인터페이스로 시작
- `just status` / `just logs` / `just restart` / `just down`: 상태, 로그, 재시작, 중지
- `just install`: 현재 체크아웃 경로로 `cubrid-gha-monitor.service`를 설치해 부팅 시 자동 시작으로 등록하고 번들 스킬을 설치합니다. 로그인 전 실행에는 `loginctl enable-linger`가 필요합니다.
- `just sync`: 번들 스킬을 갱신하고 설치된 유닛이 실행 중일 때만 재시작합니다(임시 서비스 실행 중이면 종료 코드 `2`).
- `just install-skills`: `CUBRID_GHA_MONITOR_URL`, `MONITOR_PUBLIC_URL`, `service.env`의 호스트·포트를 감지해 `skills/cubrid-gha-monitor/SKILL.md`를 `~/.agents/skills/`와 각 에이전트 디렉터리에 연결합니다.

설치된 유닛의 주소, 포트, 주기, 용량을 바꾸려면 `${XDG_CONFIG_HOME:-$HOME/.config}/cubrid-gha-monitor/service.env`에 `MONITOR_HOST`, `MONITOR_PORT`, `MONITOR_INTERVAL`, `MONITOR_BUILD_CAPACITY`, `MONITOR_GENERAL_CAPACITY`, `MONITOR_LIGHT_CAPACITY`, `GH_CONFIG_DIR`, `XDG_CACHE_HOME`을 `NAME=value` 형식으로 적고 `just restart`를 실행합니다.

서버는 바인딩 주소, `localhost`, `127.0.0.1`만 `Host` 헤더로 허용하고 나머지는 HTTP `403`으로 거절합니다. Tailscale 호스트명 등을 추가하려면 `service.env`에 쉼표로 구분한 `MONITOR_ALLOWED_HOSTS`를 설정하거나 포그라운드 실행 시 `--allow-host NAME`을 반복해 넘깁니다. 부팅 시 자동 시작을 끄려면 `systemctl --user disable cubrid-gha-monitor.service`를 실행합니다.

### 터미널 CLI

실행 중인 데몬의 `/api/snapshot`과 `/api/history`를 우선 쓰고, 데몬이 꺼져 있으면 로컬 SQLite 캐시나 GitHub CLI 직접 조회로 자동 전환합니다.

- `just my-ci`: 진행 중인 내 PR의 CI 순번(FIFO), 현재 단계, 예상 종료 시각 출력(`--all`, `--pr <번호>`, `--json` 지원)
- `just my-ci-refresh`: 데몬 캐시를 즉시 갱신하고 진행 중인 내 CI 출력
- `just my-ci-today`: 최근 24시간 내 완료된 내 PR의 CI 결과와 실패한 shard 출력
- `just my-ci-history`: 최근 3일(기본) 완료된 내 PR CI 이력 출력(`--days 1..5`, `--include-cancelled`, `--pr <번호>`, `--json` 지원)
- `just my-ci-all`: 진행 중인 내 CI와 최근 1일 완료 이력을 한 번에 요약 출력

## REST API, 문서, Agent Skill

읽기 전용 `GET` API는 캐시된 스냅샷을 재사용해 추가 GitHub API 호출을 만들지 않으며 `Access-Control-Allow-Origin: *` 헤더를 붙입니다. 사내망(`http://192.168.4.2:8765`)에서는 인증 없이 호출할 수 있습니다.

- `/api-docs`: `/openapi.json` 기반 Scalar 인터랙티브 OpenAPI 문서
- `/skill`: 에이전트 스킬 설치 안내. 원본은 `/skill/SKILL.md`, 첨부 다운로드는 `?download=1`. 기본 URL은 요청 `Host`(`X-Forwarded-Proto`) 또는 `MONITOR_PUBLIC_URL`을 따릅니다.
- `/architecture`: 서비스 구성, 수집, FIFO 모델을 설명하는 Archify 페이지

| 엔드포인트 | 메서드 | 용도 |
| --- | --- | --- |
| `/healthz` | `GET` | 서버 상태, 스냅샷 적재 여부, stale 여부 |
| `/api/prs/<pr>` | `GET` | 특정 PR의 활성 실행(FIFO 순번, 예상 종료, 남은 초)과 최근 완료 실행(`?include_jobs=true`) |
| `/api/queue` | `GET` | 활성 FIFO 대기열과 완료 예상(`pr`, `author`, `cbrd`, `run_id`, `status` 필터) |
| `/api/pools` | `GET` | `cubrid-arc-build`, `cubrid-arc`, `cubrid-arc-light` 풀별 사용률과 대기 내역 |
| `/api/runs/<run_id>` | `GET` | 특정 워크플로우 실행 상세와 작업 목록 |
| `/api/refresh` | `POST` | 백그라운드 수집 즉시 깨우기(15초 쿨다운) |

개별 테스트케이스의 flaky 여부나 실패 원인 진단은 이 서버가 아니라 CUBRID TC Health(`http://192.168.4.2:8772/`)에서 확인합니다.

## 해석 기준과 한계

대기 순서는 관측된 작업 생성 시각으로 만든 모델입니다. GitHub Actions가 엄격한 FIFO 순서를 보장하지는 않습니다. 취소, 실패, 재실행, 새 PR 트리거, 다른 저장소의 러너 점유, 러너 장애는 모델 밖입니다. 일반 풀에 설정상 빈 자리가 있어도 오래 기다리는 작업이 남으면 정체로 표시하고 예상을 멈춥니다. 이력 부족, 실행 시간 초과, 수집 실패, 미확인 풀·작업 상태에서도 예상을 제한합니다.

최근 완료 실행은 최대 100개를 조사합니다. 작업 상세의 시작·완료 예상은 풀별 모델로 계산하므로 전체 CI 완료 예상과 다를 수 있습니다. API의 `completion` 시나리오는 동일한 작업 구성이 3회 이상 완료된 경우에만 표시합니다. 세부 기준은 [docs/architecture.md](docs/architecture.md)를 참고하세요.

## 개발 및 라이선스

`just test`로 표준 라이브러리 단위 테스트를 돌리고, `just docs`로 `/architecture` 문서를 다시 빌드합니다. `just smoke`는 Playwright와 Chromium으로 데모 화면을 헤드리스 검증합니다(`just smoke home queue`처럼 일부 검사만 지정하거나 `PLAYWRIGHT_MODULE=/abs/path/to/playwright`로 경로를 지정). Playwright는 실행에 필요하지 않은 선택 도구입니다.

```sh
npm install --no-save --no-package-lock playwright
npx playwright install chromium
just smoke
```

README 다이어그램 원본은 `assets/readme/source/how-it-works.json`에 있으며 Archify의 `finalize`와 `export-svg.mjs`로 `assets/readme/how-it-works-light.svg`, `assets/readme/how-it-works-dark.svg`를 생성합니다.

이 저장소에는 별도의 `LICENSE` 파일이 없습니다.
