# CUBRID GHA monitor

CUBRID CI의 실제 작업 진행 상황과 러너 풀별 대기열을 로컬 브라우저에서 확인합니다. 시작 및 완료 시각은 조건부 추정입니다.

## 실행

Python 3.11 이상과 인증된 GitHub CLI가 필요합니다. 브라우저에는 인증 정보가 전달되지 않습니다.

```sh
just serve
```

출력된 `http://0.0.0.0:8765` 주소(기본 모든 IPv4 인터페이스 바인딩; 루프백 전용은 `HOST=127.0.0.1 just serve` 또는 `just serve --host 127.0.0.1`)로 접속합니다. 처음에는 GitHub에서 실행과 작업 상세를 수집합니다. 재시작하면 SQLite의 최근 관측값을 바로 표시하고, 백그라운드 폴링 스레드가 활성 실행을 먼저 갱신한 뒤 완료 이력을 주기적으로 갱신합니다. 같은 완료 시도의 상세는 재사용하고 스킵된 gate-only 완료 실행은 건너뛰며 `ETag` 조건부 요청(`304`)으로 API 사용량을 절약합니다. 기본 자동 갱신 주기는 5분(`--interval 300`, 30~3600초 설정 가능)이며 화면 상단의 `지금 갱신` 버튼으로 수동 갱신할 수 있습니다.

`진행 현황`(`/`)은 진행 중인 CI, 실행 중인 작업, 러너 대기 작업의 수를 각 수의 뜻과 함께 보여 줍니다. 그 아래에는 CI별 표, 러너 풀(`cubrid-arc-build`, `cubrid-arc`, `cubrid-arc-light`) 표, 최근 완료된 CI 표가 있습니다. 풀이나 작업 종류를 누르면 진행 중인 CI 표에 해당 작업이 남은 CI만 표시합니다. 화면에 쓰는 말의 뜻은 페이지 아래 `용어 설명`에 있습니다.

CI의 상태는 세 가지입니다.

- `시작 전`: 아직 실행된 작업이 하나도 없습니다.
- `실행 중`: 작업이 하나 이상 실행 중입니다. 다른 작업은 러너를 기다리고 있을 수 있습니다.
- `다음 작업 대기`: 끝난 작업은 있지만 지금 실행 중인 작업은 없습니다.

상단의 `완료 예상` 탭(`/queue`)은 진행 중인 모든 CI가 요청 순서대로(FIFO) 러너를 받는다고 가정하고 남은 작업을 시뮬레이션해 CI별 완료 예상 시각을 보여 줍니다. 기본으로 내 PR만 표시하며 머리글을 눌러 정렬합니다. 요청 순번은 진행 중인 CI를 요청 시각이 빠른 순서로 매긴 번호이며, 이미 실행 중인 CI도 포함합니다. 진행 현황 표의 완료 예상도 같은 계산을 씁니다.

상단의 `최근 완료` 탭(`/history`)은 최근 1일·3일·5일 동안 gha-ci 실행이 끝난 내 PR을 최근 완료 순으로 보여 줍니다. PR마다 기간 안 마지막 실행의 결과·완료 시각·소요 시간, 실패한 shard 목록, PR 상태(열림·초안·머지됨·닫힘)를 표시하고, 기간 안의 모든 CI를 완료 시각과 결과로 나열합니다(누르면 GitHub 실행으로 이동). 스킵된 실행은 제외하고 취소된 실행은 `취소 포함`을 켰을 때만 표시합니다. 이 탭은 별도로 최근 6일(UTC 날짜 기준)의 완료 실행을 수집하며, 페이지를 열어 둔 동안에만 10분마다 다시 수집합니다. 첫 수집은 30초 정도 걸릴 수 있습니다.

캐시 위치는 `~/.cache/cubrid-gha-monitor/observations.sqlite3`입니다. `XDG_CACHE_HOME`을 설정하면 그 디렉터리에 저장합니다. 종료하려면 `Ctrl+C`를 누릅니다. 원격 서버에서는 로컬 컴퓨터에서 `ssh -L 8765:127.0.0.1:8765 <server>`로 포트를 전달합니다.

모든 IPv4 인터페이스에서 접속을 받으려면 `just serve-for-all`을 실행하고, 브라우저에서 `http://<서버-IP>:8765`를 엽니다.

Dev2의 `192.168.4.2`에서 접속을 받으려면 `just serve-dev2`를 실행하고, `http://192.168.4.2:8765`를 엽니다.

GitHub 없이 예시를 보려면 `just demo`를 실행합니다. 예시 화면에는 DEMO가 표시됩니다. 포트나 풀 용량을 바꾸려면 `python3 -m monitor.server --help`를 확인합니다. 기본 용량은 build 10, general 450, light 16이며 2026-12-22에 확인한 설정값입니다(CUBRIDQA-1789). 라이브 서버는 수동 용량 지정(`--*-capacity` 또는 `MONITOR_*_CAPACITY`)이 없는 풀에 한해 하루 1회(`ETag` 조건부 GET) `CUBRID/qatools-internal`의 `test-infra/inventory/production/group_vars/arc/runner.yml`을 읽어 자동 동기화하고, `running > capacity`가 관측되면 1시간 쿨다운으로 조기 재확인합니다(비활성화: `--no-auto-capacity` 또는 `MONITOR_AUTO_CAPACITY=0`). 실제 가동 중인 러너 수가 아닙니다. `0`은 용량 미확인으로 취급합니다.

### 백그라운드 실행

Linux에서 systemd 사용자 서비스 관리자가 실행 중이면 `just up`으로 대시보드를 백그라운드에서 시작합니다.

- `just up`은 기본 주소 `http://127.0.0.1:8765`에서 접속을 받습니다.
- `just up-dev2`는 `http://192.168.4.2:8765`에서 접속을 받습니다.
- `just up-for-all`은 모든 IPv4 인터페이스에서 접속을 받습니다.

시작 명령은 대시보드가 포트를 열 때까지 기다린 뒤 접속 URL을 표시합니다. 나중에 실행 상태와 URL을 확인하려면 `just status`를 실행합니다. 모든 IPv4 인터페이스에서 접속을 받는 경우 로컬 URL과 확인 가능한 인터페이스의 URL을 표시합니다.

세 시작 명령은 현재 사용자의 `cubrid-gha-monitor.service`를 공유합니다. 영구 유닛(`just install`) 설치 후 `just up-dev2`, `just up-for-all`, 또는 `just up --host ... --port ... --interval 600`을 실행하면 `service.env`를 갱신하고 서비스를 재시작합니다. 재시작만 하려면 `just restart`를 실행합니다. 임시 실행(`just install` 미설치) 중 시작 옵션을 바꾸려면 `just down`으로 종료한 뒤 `just up --port 9000`처럼 다시 시작합니다.

업데이트 후 새 코드를 반영하려면 `just sync`를 실행합니다. 번들 Agent Skill(`skills/cubrid-gha-monitor/SKILL.md`)을 갱신하고, 설치된 유닛이 실행 중일 때만 재시작하며 멈춰 있으면 그대로 둡니다. 설치된 유닛 없이 임시 서비스로 실행 중이면 재시작하지 않고 종료 코드 2로 끝납니다.

스킬만 따로 설치하거나 갱신하려면 `just install-skills`를 실행합니다. `CUBRID_GHA_MONITOR_URL`, `MONITOR_PUBLIC_URL`, 또는 `service.env`의 `MONITOR_HOST`/`MONITOR_PORT`를 자동 감지해 `~/.agents/skills/cubrid-gha-monitor/SKILL.md`에 반영하고 Claude Code, Codex, Antigravity 스킬 디렉터리에 연결합니다. `just install`과 `just sync`도 이 단계를 함께 실행합니다.

서비스 상세 상태는 `systemctl --user status cubrid-gha-monitor.service`로 확인합니다. 최근 로그는 `just logs`로 확인합니다.

### 영구 사용자 서비스

유지할 체크아웃에서 `just install`을 실행하면 현재 경로와 PATH를 사용하는
사용자 유닛이 설치되고 부팅 시 자동 시작되도록 활성화(`enable`)됩니다. 실행 중인 임시 서비스는 계속 동작합니다.
전환할 때는 사용이 끝난 뒤 `just down`을 실행하고 `just up`(또는 `just up-dev2` / `just up-for-all`)으로 설치된 유닛을 시작합니다.

설치된 유닛은 기본적으로 `127.0.0.1:8765`에 바인딩합니다. 주소, 포트, 갱신 주기, 풀 용량을
수동으로 바꾸려면 `${XDG_CONFIG_HOME:-$HOME/.config}/cubrid-gha-monitor/service.env`에
`MONITOR_HOST`, `MONITOR_PORT`, `MONITOR_INTERVAL`, `MONITOR_BUILD_CAPACITY`, `MONITOR_GENERAL_CAPACITY`, `MONITOR_LIGHT_CAPACITY`를 `NAME=value` 형식으로 설정한 뒤 `just restart`를 실행합니다.
필요하면 `GH_CONFIG_DIR`이나 `XDG_CACHE_HOME`도 이 파일에 설정합니다.
서버는 바인딩 주소, `localhost`, `127.0.0.1`을 가리키는 `Host` 헤더만 받고 나머지는 403으로 거절합니다.
Tailscale 이름처럼 다른 이름으로도 열려면 이 파일에 `MONITOR_ALLOWED_HOSTS=dev2.baboon-rudd.ts.net`처럼 쉼표로 구분해 적습니다.
포그라운드 실행에서는 `--allow-host NAME`을 반복해서 줍니다.
인증에는 서비스 사용자 계정의 GitHub CLI 설정을 사용합니다.

부팅 시 자동 시작을 끄려면 `systemctl --user disable cubrid-gha-monitor.service`를 실행합니다.
로그인 전에 실행하려면 해당 사용자 계정의 systemd linger(`loginctl enable-linger`)가 필요합니다.

### 터미널에서 내 CI 확인

실행 중인 데몬이 있으면 `/api/snapshot`과 `/api/history`를 우선 재사용하고, 꺼져 있으면 로컬 SQLite 캐시나 GitHub CLI 직접 조회로 자동 대체합니다.

- `just my-ci`: 진행 중인 내 PR의 CI 순번(FIFO), 현재 단계, 예상 종료 시각을 출력합니다. `--all`(전체 활성), `--pr <번호>`, `--json` 옵션을 지원합니다.
- `just my-ci-refresh`: 데몬 캐시를 즉시 갱신한 뒤 진행 중인 내 CI를 출력합니다.
- `just my-ci-today`: 최근 24시간 동안 완료된 내 PR의 CI 결과와 실패한 shard를 출력합니다.
- `just my-ci-history`: 최근 3일(기본) 완료된 내 PR CI 이력을 출력합니다. `--days 1..5`, `--include-cancelled`, `--pr <번호>`, `--json`을 지원합니다.
- `just my-ci-all`: 진행 중인 내 CI와 최근 1일 완료 이력을 한 번에 요약 출력합니다.

## REST API, 문서, Agent Skill

팀원은 사내 네트워크(`http://192.168.4.2:8765`)에서 인증 없이 읽기 전용 JSON API를 호출할 수 있습니다. 모든 읽기 전용 `GET` API는 `Access-Control-Allow-Origin: *` 헤더를 포함합니다.

- `/api-docs`: Scalar 기반 인터랙티브 OpenAPI 문서(`/openapi.json`)
- `/skill`: 팀원 에이전트(Claude Code, Codex, Antigravity)용 `SKILL.md` 설치 안내와 `curl` 예시. `/skill/SKILL.md`로 원본을 받고 `?download=1`로 첨부 다운로드합니다. 요청 `Host`(`X-Forwarded-Proto`) 또는 `MONITOR_PUBLIC_URL`에 맞춰 기본 URL을 동적으로 렌더링합니다.
- `/architecture`: Archify로 생성한 서비스 구조·수집·FIFO 모델 설명 페이지(`just docs`로 `docs/architecture.html` 재생성)

주요 경량 엔드포인트(캐시된 스냅샷 재사용, 추가 GitHub API 호출 없음):

- `GET /healthz`: 서버 상태, 스냅샷 적재 여부, stale 여부
- `GET /api/prs/<pr>`: 특정 PR의 활성 실행(FIFO 순번, 예상 종료, 남은 초)과 최근 완료 실행(`?include_jobs=true` 지원)
- `GET /api/queue`: 전체 활성 FIFO 대기열과 완료 예상(`pr`, `author`, `cbrd`, `run_id`, `status` 필터 지원)
- `GET /api/pools`: `cubrid-arc-build`, `cubrid-arc`, `cubrid-arc-light` 풀별 사용률과 대기 내역
- `GET /api/runs/<run_id>`: 특정 워크플로우 실행 상세와 작업 목록
- `POST /api/refresh`: 백그라운드 수집 즉시 깨우기(15초 쿨다운)

개별 테스트케이스의 flaky 여부나 실패 원인 진단은 이 서버가 아니라 CUBRID TC Health(`http://192.168.4.2:8772/`)에서 조회합니다.

## 확인

`just test`는 표준 라이브러리 단위 테스트를 실행합니다. `just smoke`는 별도로 설치된 Playwright와 Chromium을 사용해 데모를 헤드리스로 확인합니다. 페이지별 검사를 동시에 실행하며, `just smoke home queue`처럼 이름을 주면 그 검사만 실행합니다. `just docs`는 `docs/architecture.archify.md`에서 `docs/architecture.html`을 다시 빌드합니다. 다른 설치 경로는 `PLAYWRIGHT_MODULE=/absolute/path/to/playwright just smoke`로 지정합니다.

선택적으로 프로젝트 디렉터리에 테스트 도구를 설치할 수 있습니다. 애플리케이션 실행에는 필요하지 않습니다.

```sh
npm install --no-save --no-package-lock playwright
npx playwright install chromium
just smoke
```

## 해석

대기 순서는 관측된 준비 작업의 생성 시각 순서로 계산한 모델입니다. GitHub가 같은 순서로 작업을 배정한다는 보장은 없습니다. 일반 풀에 설정상 빈 자리가 있어도 오래 기다리는 작업이 있으면 정체로 표시하고 예상을 중지합니다. 이력 부족, 실행 시간 초과, 수집 실패, 미확인 풀 또는 작업 상태도 예상을 제한합니다.

최근 완료 실행은 최대 100개를 조사합니다. 작업 상세의 시작·완료 예상은 풀별 모델로 계산하므로 CI의 완료 예상과 다를 수 있습니다. API의 `completion` 값(전체 완료 시나리오)은 완료된 동일 작업 구성을 세 번 이상 관측한 경우에만 표시합니다. 이후 다른 작업이 생성되거나 러너 상황이 바뀌면 이 시나리오는 맞지 않을 수 있습니다. 세부 기준은 [architecture](docs/architecture.md)를 참조하세요.
