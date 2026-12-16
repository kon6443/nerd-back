# 스토리지(MinIO) 보안 조치 — 공개 경로 읽기 전용화 + Silo 교체

> **상태(2026-12-16)** — 1~6단계 완료, 옛 앱 키도 삭제했다. 결과와 남은 일은 아래 「실행 결과」.
>
> **왜(조치 전 상황)** — 운영 MinIO(`RELEASE.2025-09-07`)에 high 취약점 5건이 미수정이다. 그중 CVE-2026-41145 는
> **access key ID 만으로 인증 없이 객체를 쓴다.** 그런데 서명 URL 의 `X-Amz-Credential` 에 앱 키 ID 가
> 평문으로 들어 있어, 이미지 URL 을 한 번 본 사람은 누구나 그 전제를 갖춘다. 스토리지 서브도메인은
> 공개돼 있다. 게다가 그 이미지는 이제 **어느 레지스트리에서도 받을 수 없다**(2026-12-14 실측) —
> 노드가 캐시를 잃으면 스택을 다시 못 띄운다.
>
> **결정(2026-12-14, 사용자 승인)** — C(공개 경로 GET 전용 + 백엔드 내부 주소) → A(Silo 이미지 교체).
> 관리형(OCI Object Storage) 이전은 하지 않는다 — 무료 API 요청 월 5만 건이 이미지 GET 에 비해 작고,
> S3 호환 API 의 CORS 지원이 확인되지 않았다.

## 실행 결과 (2026-12-15 ~ 16)

| # | 결과 |
|---|---|
| 1 | PR #96 배포. 운영 백엔드가 만든 서명 URL(표지·페이지 이미지·오디오)이 모두 206, host 는 공개 주소 |
| 2 | 이미지 tar 와 데이터 tar(2,027 엔트리, `.minio.sys` 포함) 저장. prune 이 도는 디스크와 다른 볼륨에 두었다 |
| 3 | PR #97 을 merge commit 으로 머지 → `deploy-storage` 성공. 스펙 이미지 `pgsty/silo`(고정한 digest), healthy, 객체 438개 유지, 버킷 private, 업로드·삭제 OK, 백엔드에서 별칭 200. **중단 약 3분 14초**(2 의 `scale=0` 부터 Silo 시작까지) |
| 4 | `S3_ENDPOINT` 를 별칭으로 바꾸고 `deploy-back` 수동 실행 성공. 컨테이너 env 반영 확인, 앱 키로 내부 Put·Get·Delete OK, 서명 GET 206, S3 오류 로그 0건 |
| 5 | 외부에서 서명 GET·Range 206, `Cache-Control` 유지, PUT·POST·DELETE·PATCH 405, OPTIONS 204 |
| 6 | 새 키를 옛 키와 같은 정책(`readwrite`)으로 추가, env 교체 → `deploy-back` 수동 실행 성공. 태스크 3개 모두 새 키, Put·Get·Delete OK, 새 키로 서명한 GET 206. **옛 키는 12-16 09:05 KST 에 삭제**(새 키 배포 15시간 뒤) — 남은 사용자는 새 키 1개, 옛 키 PutObject 는 403 `InvalidAccessKeyId`, 새 키 Put·Delete OK, 운영 서명 GET(표지·이미지·오디오) 206 |

**남은 일**

- [x] 옛 키 삭제
- [ ] 로컬 `apps/back/.env` 키 교체
- [ ] (후속) 앱 키 정책을 `readwrite` 에서 버킷 하나로 한정

**미검증** — 로그인이 필요한 실제 화면의 업로드 흐름(얼굴 사진·삽화 생성·TTS). 앱 키로 Put·Get·Delete 를 직접 시험한 것으로 대신했다.

## 배경 사실 (근거)

| 사실 | 근거 |
|---|---|
| 5건(41145·40344·34204·39414·62506)의 트리거는 전부 PUT 또는 POST | 각 GHSA advisory (`GHSA-hv4r-mvr4-25vw` · `GHSA-9c4q-hq6p-c237` · `GHSA-3rh2-v3gr-35p9` · `GHSA-h749-fxx7-pwpg` · `GHSA-jjjj-jwhf-8rgr`) |
| 브라우저는 서명 GET 만 쓴다 — `<Image unoptimized>` · `new Audio()`. 업로드·presigned PUT·multipart 없음 | `s3-storage.adapter.ts` · `apps/front/components/story/*` |
| SigV4 서명은 `host` 에 묶이고 MinIO 는 요청 Host 로 검증한다. `MINIO_SERVER_URL` 은 관여하지 않는다 | `X-Amz-SignedHeaders=host` · MinIO `cmd/signature-v4-utils.go` |
| 그래서 **내부 주소로 서명한 뒤 host 를 치환하던 옛 코드는 주소가 다르면 403** — 로컬 MinIO 실측 | 아래 「로컬 실측」 |
| Silo 는 4건의 수정을 2026-04-17 릴리스 노트에, CVE-2025-62506 의 수정 커밋 `c1a49490` 을 고정한 태그에 담고 있다 | github.com/pgsty/minio releases · compare |
| **MinIO·Silo 는 밑줄이 든 Host 를 400 `invalid hostname` 으로 거부한다** — 서비스 DNS `prod_nerd_storage_minio` 를 `S3_ENDPOINT` 로 쓸 수 없다. 하이픈 별칭은 통과 | 로컬 실측(두 버전 모두, AWS SDK PutObject) |

## 단계 — 순서가 곧 안전장치다

처음 계획은 C → A 였으나 **Silo 교체를 앞으로 옮겼다**(2026-12-15, 사용자 승인). 백엔드가 내부 주소로 붙으려면
하이픈 별칭이 필요하고, 별칭은 스토리지 스택을 재배포해야 생긴다. 옛 이미지로 재배포하면 레지스트리에서 받을 수
없는 이미지로 태스크를 새로 띄우는 셈이라, 별칭과 Silo 를 **한 번의 배포로** 넣는다.

### PR 을 나누는 이유

`main` 머지가 곧 배포라, 한 PR 에 묶으면 백업(2)을 건너뛰고 두 스택이 함께 뜬다.

| PR | 커밋 | 언제 머지 |
|---|---|---|
| 1 | back — presign 코드·spec | 1단계 |
| 2 | infra — 별칭 + 이미지 (커밋 2개, **한 번에** push, **squash 금지 — merge commit 으로 머지**) | 2단계 백업 직후. squash 하면 두 커밋이 하나가 돼 「이미지 커밋만 revert」를 할 수 없다. 별칭 커밋만 먼저 나가면 받을 수 없는 옛 이미지로 재배포된다 |
| 3 | docs — **이 문서 포함** | **6단계까지 끝난 뒤.** 저장소가 공개라, 조치 전에 올리면 공격 안내가 된다. 브랜치 push 도 공개다 |

**작업 브랜치 `fix/storage-presign-public-endpoint` 는 push 하지 않는다** — 코드·infra·문서 커밋이 함께 쌓여 있어 이 문서까지 공개된다.
PR 마다 새 브랜치를 만들어 해당 커밋만 cherry-pick 한다.

- PR 1 — `origin/main` 에서 새 브랜치 → 서명 코드와 뒤이은 주석 수정을 **커밋 하나로 합쳐** 올린다(`cherry-pick -n`)
- PR 2 — **PR 1 이 머지된 뒤의 최신 `origin/main`** 에서 새 브랜치 → infra 커밋 2개만. PR 1 커밋이 섞이면 `deploy-back` 이 같이 뜬다
- PR 3 — 6단계가 끝날 때까지 로컬에만 둔다
- push 직전에 `git log --stat origin/main..<브랜치>` 로 의도한 파일만 있는지 본다

### 되돌리는 순서

**역순으로만 되돌린다.** 4 가 적용된 채 1 을 revert 하면 서명 GET 이 403, 5 가 적용된 채 4 를 되돌리면 업로드가 405 다.
3 은 별칭만 남기면 단독으로 되돌릴 수 있다.

**5 를 4 보다 먼저 하면 백엔드 업로드가 전부 405 로 깨진다.** 4 를 하기 전의 백엔드는 공개 주소로 쓰기 때문이다.

| # | 무엇 | 누가 / 어떻게 | 확인 | 롤백 |
|---|---|---|---|---|
| 1 | presign 코드 배포 — 서명은 `S3_PUBLIC_URL`, I/O 는 `S3_ENDPOINT` | PR 머지 → `deploy-back` | 두 env 가 같은 값이면 **동작이 바뀌지 않는다**(spec 으로 고정). 이미지·오디오 표시 정상 | revert |
| 2 | 백업 — 옛 이미지 tar + 데이터 디렉터리 tar (아래 「2. 백업」). **여기서 스토리지가 멈추고 3 이 끝나야 돌아온다** | 사람 | 이미지 tar 와 데이터 tar 를 `tar -tf` 로 읽어 본다, `.minio.sys/` 포함 | `docker service scale prod_nerd_storage_minio=1`. `No such image` 로 거부되면 「2. 백업」의 복구 명령 |
| 3 | Silo 교체 — `infra/prod_nerd_storage.yml` 의 `image`(digest 고정) **+ 앱용 별칭 `nerd-storage`** | PR 2 머지 → `deploy-storage` (2 에서 멈춘 서비스가 여기서 다시 뜬다) | **서비스 스펙 이미지가 `pgsty/silo`**(「2. 백업」의 `inspect` 명령 — 아래 항목들은 옛 이미지로도 통과한다), 워크플로의 `mc ready local` 스모크 통과, `docker ps` 에 healthy, 서명 GET 200, 새 업로드 OK, 백엔드 컨테이너에서 별칭 200(아래 「3. 별칭 확인」) | 아래 「3. 롤백」 |
| 4 | 서버 `<DEPLOY_DIR>/env/prod_nerd_back.env` 의 `S3_ENDPOINT` 를 `http://nerd-storage:9000` 으로. `S3_PUBLIC_URL` 은 그대로 | 사람 — 파일 수정 후 **`deploy-back` 워크플로를 수동 실행**(`workflow_dispatch`, main). ⚠️ `docker service update --force` 로는 **반영되지 않는다** — `env_file` 은 `docker stack deploy` 시점에 CLI 가 읽어 서비스 스펙에 박는다(격리 Swarm 실측: `--force` 후 옛 값, 재배포 후 새 값) | **컨테이너 env 에 새 값이 들어갔는지**, 새 업로드(얼굴 사진·삽화 생성·TTS) 성공, 표지·삽화가 **화면에 실제로 보임**(서명이 실패해도 이미지 없이 응답하는 경로가 있다), 서명 URL 이 공개 도메인이고 200, 백엔드 로그에 S3 오류 없음. `S3_PUBLIC_URL` 은 `https://<도메인>` 형식 — 끝에 `/` 를 붙이지 않는다(하나는 서명이 같지만 둘이거나 경로가 붙으면 URL 이 달라지고, 스킴이 없으면 서명이 실패한다. 로컬 실측) | 값을 공개 주소로 되돌리고 `deploy-back` 재실행 |
| 5 | Caddy 스토리지 블록을 읽기 전용으로 (아래 스니펫) | 사람 — `caddy validate` → `caddy reload` | 외부에서 서명 GET 200 · Range GET 206 · `PUT` 405 · `POST` 405 | 스니펫 두 줄 제거 → reload |
| 6 | 앱 키 회전 — 기존 키 ID 는 서명 URL 로 이미 노출됐다 | 사람 — 아래 절차 | 새 키로 업로드·서명 GET OK, 옛 키로 요청 시 403 | 옛 키를 지우기 전까지는 env 만 되돌리면 된다 |

### 2. 백업

멈추지 않아도 되는 이미지 저장을 먼저 하고, 데이터는 쓰기가 없는 상태에서 뜬다. 3단계 PR 을 머지 직전까지 준비해 두고 시작한다.

```bash
# ① 서비스가 도는 동안 — 태그를 붙이고 이름으로 저장
docker tag <옛 이미지 ID> minio/minio:RELEASE.2025-09-07T16-13-09Z
docker save -o <백업 경로>/minio-2025-09-07.tar minio/minio:RELEASE.2025-09-07T16-13-09Z
# 새 이미지를 미리 받아 두면 중단이 짧다. 데이터 tar 를 둘 자리도 확인한다(prune 임계치를 넘기지 않게)
docker pull <infra/prod_nerd_storage.yml 의 image 값>
df -h <백업 경로> / ; sudo du -sh <MINIO_DATA_DIR>
# ② 여기서부터 중단 — 이미지·오디오 표시와 업로드가 실패한다
docker service scale prod_nerd_storage_minio=0
docker ps -q --filter label=com.docker.swarm.service.name=prod_nerd_storage_minio   # 비어 있어야 한다
sudo tar -C <MINIO_DATA_DIR> --numeric-owner -cpf <백업 경로>/minio-data.tar .
# ③ 바로 3단계 배포 — yml 의 replicas: 1 이 서비스를 다시 올린다
```

- 🚫 이미지 ID 로 `save` 하지 않는다 — `load` 하면 태그 없이(`<none>`) 들어와 스택이 찾지 못한다(로컬 실측).
- ①의 `docker tag` 를 ② 전에 한다. 중단하고 `scale …=1` 로 되돌릴 때 노드의 이미지로 뜬다
  (격리 Swarm 실측: 레지스트리가 없어도 태그·digest 가 로컬에 있으면 뜬다).
- 멈춘 동안 옛 이미지는 「쓰지 않는 이미지」라 prune 대상이다. ①이 끝나기 전에 ②로 가지 않는다.
- ⚠️ **멈춘 사이 이미지가 지워졌다면** `scale …=1` 이 `No such image` 로 거부된다. `load` 만 해서는 `scale` 도 `--force` 도
  안 된다 — 서비스 스펙은 digest 를 가리키는데 `load` 한 이미지에는 태그뿐이다. 스펙을 태그로 바꿔 띄운다(격리 Swarm 실측):

  ```bash
  docker load -i <백업 경로>/minio-2025-09-07.tar
  docker service update --no-resolve-image --image minio/minio:RELEASE.2025-09-07T16-13-09Z \
    --replicas 1 prod_nerd_storage_minio
  ```
- **중단 시간 기준** — PR 2 를 `main` 에 **머지하고 5분 안에 `deploy-storage` 가 시작되지 않으면** 기다리지 않고 되돌린다
  (지난 배포는 시작부터 끝까지 약 1분이었다).
  1. 대기 중인 실행을 취소하고 `cancelled` 로 끝났는지 본다. 실행이 목록에 아예 없으면 Actions 에서 `Deploy Storage`
     워크플로를 비활성화한다 — 막아 두지 않으면 되돌린 뒤에 배포가 뒤늦게 돈다.
     GitHub 장애로 둘 다 안 되면 기다리지 말고 2 를 먼저 한다
  2. `docker service scale prod_nerd_storage_minio=1`
- **시작했지만 실패했거나 5분 넘게 끝나지 않으면** 서비스 스펙의 이미지로 갈 길을 정한다. 끝나지 않은 실행은 먼저 취소한다.

  ```bash
  docker service inspect prod_nerd_storage_minio --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}'
  ```

  - `minio/minio` — 아직 교체되지 않았다. `scale …=1` 만 한다
  - `pgsty/silo` — 배포는 됐고 확인만 실패했을 수 있다. 매니저에서 `docker ps` 로 컨테이너가 healthy 인지 먼저 본다
    (`starting` 이면 1분쯤 뒤 다시). healthy 면 3단계 확인을 이어서 하고, 아니면 「3. 롤백」으로 간다
- **다시 시도할 때** — 그 사이 쓰기가 있었으므로 ②(중단·데이터 tar)를 다시 한다. tar 는 **다른 파일명**으로 떠서 교체 전 백업을 덮어쓰지 않는다. 그다음은 `main` 의 이미지에 따라 다르다.
  - `scale …=1` 로만 되돌렸다면 `main` 은 Silo 그대로다. 비활성화했다면 워크플로를 다시 켜고 `deploy-storage` 를 수동
    실행한다(`workflow_dispatch`, main)
  - 「3. 롤백」을 거쳤다면 `main` 은 **옛 이미지**다. 수동 실행하면 옛 이미지가 배포된다. revert 커밋을 다시 revert 하는 PR 을
    ② 전에 준비해 두고 ② 직후 머지한다(머지가 곧 배포다)

### 3. 별칭 확인

백엔드 이미지(slim)에는 curl 이 없어 node 로 부른다. `200` 이 찍혀야 4단계로 간다.

```bash
cid=$(docker ps -q --filter label=com.docker.swarm.service.name=prod_nerd_back_app | head -1)
docker exec "$cid" node -e "fetch('http://nerd-storage:9000/minio/health/live').then(r=>console.log(r.status))"
```

### 3. 롤백 — 옛 이미지는 레지스트리에 없다

옛 이미지는 **백업 tar 에만 있다고 본다.** 교체 전에는 운영 노드의 로컬 캐시에만 있었고(2026-12-15 확인: 태그 `<none>`,
서비스 스펙이 `minio/minio:RELEASE.2025-09-07T16-13-09Z@sha256:14cea493…` 로 digest 참조), Silo 로 바꾼 지금은
「쓰지 않는 이미지」라 디스크 임계치에서 도는 root cron 의 `docker system prune -af` 에 **언제든 지워질 수 있다.**

- **되돌릴 때**
  1. 운영 노드에서 `docker load -i <tar>` → `docker image ls minio/minio` 에 태그가 보이는지 확인
  2. `infra/prod_nerd_storage.yml` 의 **이미지 커밋만** revert → main → `deploy-storage`.
     별칭 `nerd-storage` 는 남긴다 — 빠지면 4단계 이후의 백엔드가 스토리지를 잃는다(그래서 별칭은 별도 커밋이다).
     되돌린 값은 **태그만** 있어야 한다. `load` 한 이미지에는 레지스트리 digest 가 남지 않아
     `@sha256:…` 참조로는 찾지 못한다(로컬 실측)
  3. `could not be accessed on a registry` 경고는 예상된 것이다 — 노드에 같은 태그가 있으면 그것으로 뜬다
  4. 확인은 3단계와 같다(헬스체크·서명 GET·업로드). 단, 스펙 이미지는 `minio/minio` 여야 한다. **2분 뒤에도 healthy 인지** 다시 본다
- ⚠️ **1 을 빼먹고 배포했다면** 태스크가 `No such image` 로 거부되고 서비스가 멈춘 채 남는다. 뒤늦게 `load` 하고 재배포해도
  뜨지 않는다(스펙이 그대로라 새 태스크를 만들지 않는다). `load` 뒤
  `docker service update --force prod_nerd_storage_minio` 로 다시 띄운다.
- 🚫 **Silo 로 도는 동안 `mc admin config set` 을 하지 않는다.** 설정 파일에 옛 버전이 모르는 키(`sts_trusted_proxies`)가
  적혀, 되돌린 옛 버전이 cluster 503 → unhealthy 로 종료된다. 종료 코드가 0 이라 `on-failure` 재시작도 걸리지 않는다.
  Silo 로 **처음 만든** 볼륨도 같다. 사용자 추가·삭제(앱 키 회전)는 괜찮다.
- **데이터는 되도록 복원하지 않는다.** 위 절차만으로 Silo 기간에 올라온 객체와 새 앱 키가 그대로 남는다.
  - `config set` 을 해 버려 옛 버전이 cluster 503 이면 **설정만** 되돌린다(실측: 새 객체·새 키 유지, healthy):

    ```bash
    docker service scale prod_nerd_storage_minio=0
    sudo mv <MINIO_DATA_DIR>/.minio.sys/config/config.json <백업 경로>/config.json.silo
    sudo tar -C <MINIO_DATA_DIR> --numeric-owner -xpf <백업 경로>/minio-data.tar ./.minio.sys/config/config.json
    # 이어서 위 1~4. 옛 이미지 yml 이 이미 배포돼 있으면 docker service scale prod_nerd_storage_minio=1
    ```
  - 🚫 **전체 복원은 데이터가 손상됐을 때만 쓴다.** 백업 뒤에 올라온 객체가 사라져 DB 의 키가 깨진 이미지를 가리키고,
    앱 키를 이미 바꿨다면 새 키도 사라지고 **지운 옛 키가 되살아난다.** 복원 직후 새 키를 다시 만들고 옛 키를 지운다(「6. 앱 키 회전」).
    서비스를 먼저 멈추고(`scale …=0`, 컨테이너가 없는지 확인), 기존 디렉터리는 지우지 말고 옆으로 옮긴 뒤 새 디렉터리에 푼다.

위 롤백은 격리된 Swarm(Docker 24)에서 이 yml 로 실측했다(2026-12-15) — 구 → Silo → 구 이미지 삭제 → tar `load` →
이미지만 되돌린 yml 배포. 옛 이미지는 소스 빌드본에 `mc` 를 얹은 것이라, 공식 이미지 자체로는 **미검증**이다.

### 5. Caddy 스니펫

아래 `@notread` 와 `respond` 두 줄을 스토리지 서브도메인 블록에서 **`reverse_proxy` 와 같은 블록 안, 그 앞**에 둔다. Host 는 바꾸지 않는다
(`header_up Host` 를 넣으면 서명이 깨진다).

🚫 `reverse_proxy` 가 `handle { }` 안에 있는데 이 두 줄을 바깥에 두면 **차단이 조용히 무시된다** — Caddy 는
`handle` 을 `respond` 보다 먼저 평가하고 거기서 끝낸다(로컬 실측: PUT 이 200 으로 통과). 적용 전에 현재 블록 모양을 본다.
그래서 5단계의 「외부에서 PUT 405」 확인은 생략할 수 없다.

적용한 블록 전체다(2026-12-15). 조치 전 블록에 `@notread` 와 `respond` 두 줄만 더한 것이다.

```caddy
<스토리지 서브도메인> {
	@notread not method GET HEAD OPTIONS
	respond @notread 405
	header ?Cache-Control "private, max-age=86400, no-transform"
	reverse_proxy prod_nerd_storage_minio:9000
}
```

로컬 실측(2026-12-15, Caddy 2.11.9 + 고정한 Silo, 주소만 시험 값) — `caddy validate` 통과 · 서명 GET 200 · Range 206 ·
PUT·POST·DELETE·PATCH 405. `Cache-Control` 은 객체에 없으면 기본값이 붙고, 있으면 객체 값이 유지된다.
CORS preflight(`OPTIONS`)는 MinIO 까지 가서 204 — 허용한 origin 에만 `Access-Control-Allow-Origin` 이 붙는다.

- 서명 URL 에 `HEAD` 를 보내면 403 이 정상이다 — GET 으로 서명했기 때문. 브라우저는 HEAD 를 쓰지 않는다.
- 이 차단은 **공개 경로만** 막는다. 내부 망 경로의 취약점은 3단계(Silo 교체, 완료)가 맡는다.

### 6. 앱 키 회전

`mc` 는 **MinIO 컨테이너 안에서** `http://127.0.0.1:9000` 으로 쓴다. 공개 주소는 5단계 뒤 쓰기가 405 이고, 서비스 DNS 는
밑줄 때문에 400 이다. 별칭은 컨테이너에 저장되므로 3단계에서 컨테이너가 바뀌면 사라진다 — 먼저 다시 만든다:

```bash
cid=$(docker ps -q --filter label=com.docker.swarm.service.name=prod_nerd_storage_minio)
docker exec -it "$cid" sh -c 'mc alias set root http://127.0.0.1:9000 \
  "$(cat /run/secrets/prod_nerd_storage_root_user)" "$(cat /run/secrets/prod_nerd_storage_root_pw)"'
# 아래 mc 명령은 docker exec -it "$cid" mc … 로 실행하고 <alias> 는 root 다
```

1. `mc admin user info <alias> <옛 키>` — **옛 키에 붙은 정책 이름을 확인**한다
   → `mc admin user add <alias> <새 키> <새 시크릿>` → `mc admin policy attach <alias> <같은 정책> --user <새 키>`.
   내장 `readwrite` 는 전 버킷 권한이다. 지금 버킷이 하나라 실효 차이는 없지만 「버킷 하나만」 원칙과는 다르다
2. 서버 `prod_nerd_back.env` 의 `S3_ACCESS_KEY_ID` · `S3_SECRET_ACCESS_KEY` 교체 → `deploy-back` 수동 실행(4단계와 같은 이유)
3. 새 키 확인 후 **1시간 이상 지나서** — 옛 키로 이미 발급한 서명 URL(만료 1시간)이 끊기지 않게 — `mc admin user remove <alias> <옛 키>`
4. 로컬 `apps/back/.env` 도 교체 — `pnpm back templates:webp` · `sessions:webp` 가 쓴다.

⚠️ **5단계 이후 로컬에서 공개 주소로 쓰기는 405 다** — 위 두 스크립트와, `STORAGE_PROVIDER=s3` 로 띄운
`pnpm back dev` 의 업로드가 해당한다. 쓰기가 필요하면 `S3_ENDPOINT` 를 터널 주소로 둔다.
🚫 업로드·삭제에 `STORAGE_PROVIDER=local` 을 쓰지 않는다 — DB 를 공유하므로 행은 운영 DB 에, 파일은 노트북에만 남는다([`apps/back/README.md`](../../apps/back/README.md)).

CI 시크릿에는 앱 키가 없다(`deploy-*.yml` · `ci-back.yml` 확인).

## 로컬 실측 (2026-12-14)

가짜 자격증명·임시 볼륨, 운영 스택과 같은 `user`·`command`·env(`_FILE` 시크릿 포함). 옛 이미지를 받을 수 없어
같은 태그를 소스(`github.com/minio/minio` 태그 `RELEASE.2025-09-07T16-13-09Z`)에서 빌드해 대조했다.

| 단계 | 결과 |
|---|---|
| 옛 버전: 버킷·앱 키 생성, 이미지·오디오 업로드, 서명 GET | PASS |
| 같은 볼륨 → Silo: 헬스체크 `mc ready local`, CORS 헤더, 기존 객체 조회(메타데이터 보존), 서명 GET, 새 업로드·삭제 | PASS |
| Silo 가 쓴 볼륨 → 옛 버전 재기동 → 다시 Silo | PASS |
| 옛 방식(내부 서명 + host 치환) | 모든 단계에서 403 |
| Caddy GET 전용 시뮬레이션 | 서명 GET 200 · Range 206 · 서명 PUT/DELETE 405 · 41145 형태 PUT 405 · S3 Select POST 405 |

**미검증** — 41145 를 MinIO 에 직접 재현하지 못했다(페이로드 불확실, 두 버전 모두 400). Silo 의 수정은
릴리스 노트와 수정 커밋 포함 여부로만 확인했고, 공개 경로의 쓰기는 5단계에서 따로 막았다. 버킷 anonymous 정책은 3단계에서 private 로 확인했다(「실행 결과」).
