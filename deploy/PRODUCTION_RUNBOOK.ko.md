# 운영 배포 방법

[신규 설치](../docs/INSTALL.md) · [인증과 복구](../docs/RUNBOOK.md) · [MCP 및 모델 설정](../docs/AGENT_INTEGRATION.md) · [개발 환경 검증](../docs/VALIDATION.md)

아래 주소·계정·파일 경로와 명령은 기존 배포 환경에 맞춘 예시다. 새 설치에서는 대상 서버와 프록시의 실제 값으로 교체한다. 저장소의 Compose와 운영 전용 설정은 포트 공개 범위와 모델 전송 정책이 다를 수 있다. 배포 전 실제 구성과 마운트를 비교한다.

마지막 기록은 2026-11-04 02:07:58 KST이다. 당시 이미지는 `paikp:ontology-consistency-20261104-fe69482`, 실행 소스는 `fe6948262201e8e62ecbe4917c68099f7eeda752`이다. 활성 문서 987개의 온톨로지 재처리, 32개 지식팩의 운영 HTTPS 검색·개체 진단·MCP 속성 검증을 완료했다. [운영 검증 기록](../docs/ONTOLOGY_PRODUCTION_REVIEW_2026_11_04.md)에 결과와 복구 경로가 있다. 아래 명령은 실패하면 다음 단계로 넘어가지 않는다.

## 운영 환경

| 항목 | 값 |
|---|---|
| 서비스 URL | https://graph.cratos112.com |
| SSH 접속 | `root@46.250.249.9` |
| 로컬 작업 폴더 | `C:\workspace_codex\AI Knowledge Platform` |
| 서버 작업 폴더 | `/opt/paikp` |
| Compose 파일 | `/opt/paikp/compose.yaml` |
| 애플리케이션 소스 | `/opt/paikp/app` |
| 영구 데이터 | `/opt/paikp/data` |
| 컨테이너 데이터 경로 | `/var/lib/paikp` |
| Compose 서비스 / 컨테이너 | `paikp` / `paikp-paikp-1` |
| 애플리케이션 포트 | `127.0.0.1:4310` |
| 인증 방식 | `local` |
| 실행 환경 | Docker 이미지의 Node.js 24.21.0 |

접속에는 기존 SSH 자격 증명을 사용한다. 비밀번호·개인 키·실제 `.env` 값은 이 문서나 배포 압축 파일에 넣지 않는다. 서버의 `/opt/paikp/.env`와 영구 데이터는 소스 교체와 별도로 유지한다. TLS·암호화 키 관리 설명은 [배포 환경 안내](README.md)를 참고한다.

## 1. 로컬 검증과 배포 묶음 생성

- `PAIKP_PUBLIC_ORIGIN`과 `PAIKP_MCP_ALLOWED_ORIGINS`에 실제 서비스의 HTTPS 원점을 설정한다. 프록시가 `/mcp`에 Authorization과 Origin을 전달하는지 확인한다. 인증 헤더와 토큰 교체 응답은 로그에서 제외한다.
- 현재 답변·임베딩·사실 검증 모델과 외부 전송 정책, 기존 백업과 키를 확인한다. 루프백 모델을 쓰려면 **앱 컨테이너 안에서** 허용한 원점의 `/v1/models`에 접근할 수 있어야 한다. Pi의 로컬 모델은 Pi가 설치된 기기에서 설정한다.
- 연결 소유자, 접근·연결 만료일과 회수 상태를 확인한다. 비밀값은 배포 묶음에 넣지 않는다. 무기한 연결과 토큰을 지원하는 버전에서 이전 버전으로 돌아갈 때는 DB와 이미지의 복원 시점을 맞춘다.

Windows PowerShell에서 실행한다.

```powershell
Set-Location -LiteralPath 'C:\workspace_codex\AI Knowledge Platform'
npm run check
if ($LASTEXITCODE -ne 0) { throw '검사 실패: 배포를 중단합니다.' }
npm run build
if ($LASTEXITCODE -ne 0) { throw '빌드 실패: 배포를 중단합니다.' }
```

고대철학 편집 원본을 바꿨다면 검사 전에 `npm run pack:ancient-philosophy`로 Markdown과 `packs/ancient-philosophy/document-pack.json`을 재생성한다. 기본 참고 자료팩 편집 원본을 바꿨다면 `npm run pack:references`로 등록된 자료팩과 Markdown을 재생성한다. Docker 빌드는 서버에서 다시 수행하므로 로컬 `dist`, `dist-server`, `node_modules`를 전송할 필요는 없다.

검증한 변경을 먼저 검토·커밋한 뒤 해당 커밋으로 배포 묶음을 만든다. 아래 명령은 미커밋 변경이 있으면 중단하며, Git 커밋의 파일만 압축한다. `output`, 비밀 설정, 실행 데이터와 빌드 산출물은 커밋하지 않는다.

```powershell
@'
import datetime, hashlib, json, pathlib, subprocess

root = pathlib.Path.cwd().resolve()
output = root / 'output'
if subprocess.check_output(['git', 'status', '--porcelain']).strip():
    raise RuntimeError('검토·커밋하지 않은 변경이 있습니다')
commit = subprocess.check_output(['git', 'rev-parse', 'HEAD']).decode().strip()
output.mkdir(exist_ok=True)
release = 'knowledge-' + datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%d-%H%M%S')
files = subprocess.check_output(['git', 'ls-tree', '-r', '--name-only', '-z', commit]).decode('utf8').split('\0')
files = [name for name in files if name]
archive = output / (release + '.tar.gz')
if archive.exists():
    raise RuntimeError('Release already exists')
subprocess.run(['git', 'archive', '--format=tar.gz', '--output=' + str(archive), commit], check=True)
manifest = {'release': release, 'archive': str(archive), 'files': len(files),
            'sha256': hashlib.sha256(archive.read_bytes()).hexdigest(),
            'git_commit': commit}
(output / 'deployment-latest.json').write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf8')
print(json.dumps(manifest))
'@ | python -
if ($LASTEXITCODE -ne 0) { throw '배포 묶음 생성 실패' }
```

릴리스 이름은 매번 새로 만든다. manifest의 Git SHA는 압축한 커밋을, SHA-256은 실제 전송 파일을 식별한다. Docker 빌드의 `.dockerignore`는 Git 커밋에서 배포 압축 파일을 만드는 절차와 별도로 작동한다.

## 2. 전송과 SSH 접속

같은 PowerShell에서 프로젝트 전용 SSH 키를 명시하여 전송한다. 개인 키 내용이나 비밀번호를 대화·명령·로그에 기록하지 않는다.

```powershell
$releaseInfo = Get-Content -LiteralPath 'output/deployment-latest.json' -Raw | ConvertFrom-Json
$deployKeyPath = Join-Path $env:USERPROFILE '.ssh/paikp_prod_deploy'
scp -i $deployKeyPath -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=yes $releaseInfo.archive "root@46.250.249.9:/opt/paikp/$($releaseInfo.release).tar.gz"
if ($LASTEXITCODE -ne 0) { throw '전송 실패' }
ssh -tt -i $deployKeyPath -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=yes root@46.250.249.9
```

이 명령은 이미 확인된 호스트 키를 사용한다. 새로운 장비에서 접속한다면 별도의 신뢰할 수 있는 경로로 서버 지문을 확인하고 `known_hosts`에 등록한다. `oci-a1` 별칭은 이 운영 서버의 배포 대상으로 사용하지 않는다.

## 3. 서버에서 사전 확인·압축 해제·이미지 빌드

이후 명령은 서버의 Bash에서 실행한다. 아래 두 값은 방금 생성한 로컬 manifest에서 가져온다. `<...>`를 실제 값으로 바꾼다.

```bash
cd /opt/paikp
export RELEASE='<새 릴리스 이름>'
export ARCHIVE_SHA256='<로컬 manifest의 sha256>'
docker inspect --format '{{.Config.Image}} {{.State.Status}} {{.State.Health.Status}}' paikp-paikp-1
df -h /opt/paikp
```

현재 이미지·실행 상태·여유 공간과 데이터 마운트를 확인한다. 컨테이너 전체 설정이나 `.env`를 출력하면 비밀 값이 노출될 수 있으므로 필요한 항목만 조회한다. 새 이미지와 백업을 함께 보관할 공간이 필요하다.

```bash
python3 - <<'PY'
import hashlib, json, os, pathlib, re, subprocess, tarfile
base = pathlib.Path('/opt/paikp').resolve()
release, expected = os.environ['RELEASE'], os.environ['ARCHIVE_SHA256']
assert re.fullmatch(r'[a-z0-9][a-z0-9-]{0,100}', release)
assert re.fullmatch(r'[a-f0-9]{64}', expected)
archive = base / (release + '.tar.gz')
assert hashlib.sha256(archive.read_bytes()).hexdigest() == expected
stage = base / ('app-next-' + release)
assert not stage.exists()
container = json.loads(subprocess.check_output(['docker', 'inspect', 'paikp-paikp-1']))[0]
assert container['State']['Status'] == 'running'
assert any(m.get('Source') == str(base/'data') and m.get('Destination') == '/var/lib/paikp' for m in container['Mounts'])
record = {'release': release, 'archive_sha256': expected,
          'previous_image': container['Config']['Image'], 'previous_image_id': container['Image']}
record_path = base / ('release-' + release + '.json')
assert not record_path.exists()
record_path.write_text(json.dumps(record, indent=2) + '\n')
stage.mkdir()
with tarfile.open(archive, 'r:gz') as tar:
    for member in tar.getmembers():
        assert (stage/member.name).resolve().is_relative_to(stage)
        assert member.isfile() or member.isdir()
    tar.extractall(stage)
assert (stage/'Dockerfile').is_file()
assert (stage/'package-lock.json').is_file()
print('압축 파일 검증 및 배포 준비 완료')
PY
```

서비스를 실행한 상태에서 새 이미지를 빌드한다.

```bash
docker build -t "paikp:$RELEASE" "/opt/paikp/app-next-$RELEASE" > "/opt/paikp/build-$RELEASE.log" 2>&1
docker image inspect --format '{{.Id}}' "paikp:$RELEASE"
```

빌드가 실패하면 `/opt/paikp/build-<릴리스>.log`를 확인한다. 실패한 이미지를 활성화하지 않는다. 이 단계까지는 기존 서비스가 계속 실행된다.

## 4. 일관된 백업과 서비스 교체

아래 스크립트는 이전 이미지와 Compose 파일을 보존하고, `paikp`만 중지한 상태에서 DB와 원본 파일을 백업한다. 기존 `data/backups`는 중첩 압축하지 않고 서버에 유지한다. 이후 준비한 소스와 이미지로 교체한다. 준비한 경로와 백업 경로가 `/opt/paikp` 안에 있는지 검사한다.

```bash
python3 - <<'PY'
import json, os, pathlib, re, shutil, subprocess, tarfile
base = pathlib.Path('/opt/paikp').resolve()
release = os.environ['RELEASE']
assert re.fullmatch(r'[a-z0-9][a-z0-9-]{0,100}', release)
app, data, compose = base/'app', base/'data', base/'compose.yaml'
stage, old_app = base/('app-next-'+release), base/('app-before-'+release)
old_compose = base/('compose-before-'+release+'.yaml')
old_data = base/('data-before-'+release+'.tar.gz')
for target in (app, data, compose, stage, old_app, old_compose, old_data):
    assert target.resolve().is_relative_to(base)
assert app.is_dir() and data.is_dir() and stage.is_dir()
assert not any(p.exists() for p in (old_app, old_compose, old_data))
record_path = base/('release-'+release+'.json')
record = json.loads(record_path.read_text())
current = json.loads(subprocess.check_output(['docker','inspect','paikp-paikp-1']))[0]
assert current['Image'] == record['previous_image_id']
subprocess.run(['docker','image','inspect','paikp:'+release], stdout=subprocess.DEVNULL, check=True)
text = compose.read_text()
assert text.count('image: '+record['previous_image']) == 1
command = ['docker','compose','--project-directory',str(base),'-f',str(compose),'--ansi','never']
subprocess.run(['docker','tag',record['previous_image_id'],'paikp:before-'+release], check=True)
shutil.copy2(compose,old_compose)
old_compose.chmod(0o600)
subprocess.run(command+['stop','paikp'], check=True)
with tarfile.open(old_data,'w:gz') as tar:
    tar.add(data,arcname='data',filter=lambda item: None if item.name == 'data/backups' or item.name.startswith('data/backups/') else item)
old_data.chmod(0o600)
record.update({'source_backup':str(old_app),'compose_backup':str(old_compose),
               'data_backup':str(old_data),'previous_image_alias':'paikp:before-'+release,
               'image':'paikp:'+release})
record_path.write_text(json.dumps(record,indent=2)+'\n')
app.rename(old_app)
stage.rename(app)
compose.write_text(text.replace('image: '+record['previous_image'],'image: paikp:'+release))
subprocess.run(command+['up','-d','--no-build','--pull','never','--no-deps','paikp'],check=True)
PY
```

교체 중 서비스가 잠시 중단된다. 새 컨테이너는 기존 `/opt/paikp/data`를 그대로 사용하며, 애플리케이션 시작 시 기본 문서 팩과 자동 지식 구성을 반영한다. `PAIKP_SEED_DEMO=false`, `PAIKP_AUTH_MODE=local`, 기존 포트·마운트·런타임 비밀 설정을 유지한다. 위 재사용 예시는 실패 시 자동 복구를 실행하지 않으므로, 교체 단계에서 오류가 발생하면 아래 복구 절차를 사용한다.

## 5. 배포 검증

1. 아래 상태 점검에 이어 관리자 계정으로 **운영과 감사**를 확인한다. 외부 모델 사용이 승인된 경우에만 합성 응답 검사를 실행한다.
2. 개인 테스트 계정에서 **MCP 연결**을 열고 읽기 권한과 테스트용 컬렉션만 선택한다. 짧은 기한으로 발급 후 연결 테스트와 검색 체험에서 알려진 근거를 확인한다.
3. Pi 기본 MCP를 사용한다면 [직접 호출 설정](../docs/AGENT_INTEGRATION.md#pi에서-로컬-모델로-검색하기)과 `pi mcp list`로 확인한다. 테스트 연결의 토큰을 교체해 이전 접근 토큰이 거절되는지 확인한다. 마지막에 테스트 연결을 회수한다. 기존 사용자 연결은 보존한다.
4. 기존 자료 접근, 권한 거절, 업로드·검사·색인과 실제 백업 검증을 기록한다. 장애가 있으면 다음 절의 복구 기준과 비교한다.

서버에서 헬스 응답과 컨테이너 상태를 확인한다. 시작 직후에는 초기 자료 등록과 Docker 헬스 검사 주기를 기다려야 할 수 있다.

```bash
curl --fail --silent --show-error http://127.0.0.1:4310/healthz
docker inspect --format '{{.Config.Image}} {{.State.Health.Status}}' paikp-paikp-1
```

공개 HTTPS 경로는 Windows PowerShell에서도 확인할 수 있다.

```powershell
Invoke-RestMethod 'https://graph.cratos112.com/healthz'
(Invoke-WebRequest 'https://graph.cratos112.com/').StatusCode
```

`/healthz`가 정상이어도 자료 등록·화면 변경까지 확인해야 한다. 공개 HTML이 참조하는 JavaScript/CSS 자산을 열어 새 빌드가 제공되는지 확인하고, 로그인 후 Wiki 카테고리·지식팩·온톨로지 목록과 검색을 확인한다. `1.1.0` 같은 앱 버전 문자열만으로 릴리스를 구분하지 않는다. 컨테이너 이미지 태그, 이미지 ID, manifest와 자산 파일 이름을 함께 사용한다.

SQLite는 컨테이너의 Node.js 24에서 읽기 전용으로 확인한다. 서버 호스트의 Node.js 버전에 의존하지 않는다.

```bash
docker exec -i paikp-paikp-1 node --input-type=module <<'JS'
import {DatabaseSync} from 'node:sqlite';
const db=new DatabaseSync('/var/lib/paikp/paikp.sqlite',{readOnly:true});
console.log(JSON.stringify({
  collections:db.prepare("SELECT collection_id,count(*) AS documents FROM documents WHERE status<>'deleted' GROUP BY collection_id").all(),
  wiki:db.prepare("SELECT category_id,count(*) AS pages FROM materialized_pages WHERE status='published' AND stale=0 GROUP BY category_id").all(),
  integrity:db.prepare('PRAGMA integrity_check').get()
},null,2));
db.close();
JS
```

2026-10-07 고대철학 릴리스의 검증 기준은 다음과 같다. 이후 문서가 추가됐다면 그때의 사전 기록과 비교한다.

| 검증 항목 | 확인 결과 |
|---|---|
| 전체 회귀 검사 | 275개 통과 |
| 공개 홈페이지·헬스 응답 | HTTP 200 |
| 고대철학 문서 / 게시 Wiki / 지식팩 항목 | 각각 50개 |
| 고대철학 온톨로지 | 활성, 정의 20개 |
| 고대철학 그래프 | 노드 1,265개, 관계 1,416개 |
| 검색 | 맹자·에피쿠로스·상키야·나가르주나 정상 |
| 권한 | 다른 컬렉션 권한으로 고대철학 Wiki가 노출되지 않음 |
| 기존 자료 | 고전문학 100개·세계사 100개·기존 운영 자료 23개 유지 |
| SQLite | `integrity_check: ok` |
| 자동 구성 | 문서 추가·프로필 확장·중복 수집·삭제 동기화 정상 |

배포된 코드의 추가·삭제 검증은 `/tmp/paikp-...` 안의 별도 데이터베이스로 실행한다. 운영 데이터에 검증용 문서를 넣지 않는다. 당시 운영 검증 스크립트 `output/verify-philosophy-production.mjs`와 격리 검증 스크립트 `output/philosophy-deployed-smoke.mjs`는 로컬에 보관했다. `output`은 Git·배포 묶음에서 제외되므로, 다음 배포에서도 이 파일이 필요하면 별도로 보관하거나 문서의 절차로 검증한다.

## 6. 이전 버전 복구

복원 시점 이후의 권한 변경과 세션·연결 회수가 되돌아갈 수 있다. 재공개 전 소유자 권한과 토큰 상태를 대조하고 필요한 연결을 다시 회수한다. 새 토큰 발급 후 앱의 환경변수도 갱신한다.

새 이미지가 시작되지 않거나 자료 검증이 실패하면 이전 Compose 파일·소스·데이터 백업을 기준으로 복구한다. 데이터 복구는 배포 후 변경 사항도 백업 시점으로 되돌리므로, 복구 전 데이터를 별도 폴더에 보존한다. 아래 예시는 4단계의 소스 교체까지 진행돼 `app-before-<릴리스>`가 만들어진 경우에 사용한다. 그 전에 실패했다면 기존 소스가 그대로 있는지 확인하고, 백업 Compose를 복원한 뒤 기존 서비스를 시작한다.

```bash
python3 - <<'PY'
import datetime, json, os, pathlib, re, shutil, subprocess, tarfile
base=pathlib.Path('/opt/paikp').resolve()
release=os.environ['RELEASE']
assert re.fullmatch(r'[a-z0-9][a-z0-9-]{0,100}',release)
record=json.loads((base/('release-'+release+'.json')).read_text())
old_app=base/('app-before-'+release)
old_compose=base/('compose-before-'+release+'.yaml')
backup=base/('data-before-'+release+'.tar.gz')
assert old_app.is_dir() and old_compose.is_file() and backup.is_file()
previous_alias=record['previous_image_alias']
previous=json.loads(subprocess.check_output(['docker','image','inspect',previous_alias]))[0]
assert previous['Id']==record['previous_image_id']
with tarfile.open(backup,'r:gz') as tar:
    for member in tar.getmembers():
        assert (base/member.name).resolve().is_relative_to(base/'data')
        assert member.isfile() or member.isdir()
stamp=datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%d-%H%M%S')
failed_app=base/('app-failed-'+release+'-'+stamp)
failed_data=base/('data-failed-'+release+'-'+stamp)
for target in (old_app,old_compose,backup,failed_app,failed_data,base/'app',base/'data'):
    assert target.resolve().is_relative_to(base)
assert not failed_app.exists() and not failed_data.exists()
command=['docker','compose','--project-directory',str(base),'-f',str(base/'compose.yaml'),'--ansi','never']
subprocess.run(command+['stop','paikp'],check=True)
if (base/'app').exists():
    (base/'app').rename(failed_app)
old_app.rename(base/'app')
compose_text=old_compose.read_text()
app_service=re.search(r'(?ms)^  paikp:\n.*?(?=^  [a-zA-Z0-9_-]+:|^volumes:|\Z)',compose_text)
assert app_service
service_text,count=re.subn(r'(?m)^    image: .+$','    image: '+previous_alias,app_service.group(),count=1)
assert count==1
(base/'compose.yaml').write_text(compose_text[:app_service.start()]+service_text+compose_text[app_service.end():])
(base/'data').rename(failed_data)
with tarfile.open(backup,'r:gz') as tar:
    tar.extractall(base)
if (failed_data/'backups').exists() and not (base/'data'/'backups').exists():
    shutil.copytree(failed_data/'backups',base/'data'/'backups')
subprocess.run(command+['up','-d','--no-build','--pull','never','--no-deps','paikp'],check=True)
print(json.dumps({'restored_image':previous_alias,
                  'preserved_data':str(failed_data),'preserved_source':str(failed_app)}))
PY
```

복구 후에도 5단계의 헬스·자료·검색 검증을 수행한다. 데이터 백업만으로 암호화 키가 복구되는 것은 아니므로, 해당 데이터의 키 버전에 맞는 `PAIKP_MASTER_KEY`와 `PAIKP_KEY_REGISTRY`를 유지해야 한다. 실패 자료·이전 이미지·백업 파일은 복구 확인 후 보존 정책에 따라 정리한다.

## 2026-10-07 고대철학 배포 기록

- 릴리스: `ancient-philosophy-20261007-130628`
- 배포 이미지: `paikp:ancient-philosophy-20261007-130628`
- 이전 이미지: `paikp:auto-knowledge-20261006-095441`
- 전송 파일 SHA-256: `15fa9ee3c829fb65abb36320e680c75261514e9184fafb9d2a183281aeb6fde5`
- 서버 manifest: `/opt/paikp/release-ancient-philosophy-20261007-130628.json`
- 소스 백업: `/opt/paikp/app-before-ancient-philosophy-20261007-130628`
- Compose 백업: `/opt/paikp/compose-before-ancient-philosophy-20261007-130628.yaml`
- 데이터 백업: `/opt/paikp/data-before-ancient-philosophy-20261007-130628.tar.gz`
- 이전 이미지 별칭: `paikp:before-ancient-philosophy-20261007-130628`
- 공개 JavaScript 자산: `/assets/index-DPvRAYq_.js`
- 로컬 릴리스 기록: `output/ancient-philosophy-20261007-130628.json` (Git에 포함하지 않는 운영 산출물)

다음 배포에서는 manifest에 검사 결과·실제 이미지·백업 경로·배포 시각·검증 결과를 기록하고, 이 문서와 [현재 운영 배포 정보](README.md#production-deployment-recorded-on-2026-11-04)를 갱신한다.

## 2026-10-10 기본 참고 자료팩 배포 기록

- 배포 시각: 2026-10-10 22:18:48 KST
- 릴리스 / 이미지: `reference-cfeb271-20261010-124704` / `paikp:reference-cfeb271-20261010-124704`
- 소스 커밋: `cfeb271fbc715ac7e05db8442d9e11d32c6f0bf0`
- 전송 파일 SHA-256: `2c8cf14bfadc56ff06194e6ddf52c7b59b179ac32faadbb20eb1bc936ac66da8`
- 이전 이미지: `paikp:knowledge-a2da66a-20261010-context`
- 서버 manifest: `/opt/paikp/release-reference-cfeb271-20261010-124704.json`
- 소스 백업: `/opt/paikp/app-before-reference-cfeb271-20261010-124704`
- Compose 백업: `/opt/paikp/compose-before-reference-cfeb271-20261010-124704.yaml`
- 데이터 백업: `/opt/paikp/data-before-reference-cfeb271-20261010-124704.tar.gz`
- 데이터 백업 SHA-256: `5037048b5c9e07ae8408d55eb675de2e8af0f51bbe774646c39a00a91a574289`
- 이전 이미지 별칭: `paikp:before-reference-cfeb271-20261010-124704`
- 공개 자산: `/assets/index-3wJqqQOt.js`, `/assets/index-BMFQJpdy.css`
- 검사 로그: `/opt/paikp/check-reference-cfeb271-20261010-124704`
- 검증 결과: [기본 자료팩 운영 배포 기록](../docs/reviews/reference-packs-production-2026-10-10.json)

운영 자료팩은 통계·과학적 사고 20개, 컴퓨터·AI 기초 30개, 지식 조직 10개, 근현대 철학 30개, 한국사 40개, 경제·산업 25개, 기후·에너지 25개다. 문서와 Wiki는 각각 총 180개이며 출처 근거와 활성 온톨로지 7개를 확인했다. 기존 문서/버전 303개와 Wiki 302개, 계정은 해시가 동일하다. SQLite 무결성은 정상이며 누락된 원문 객체는 없다. 브라우저 직접 조작·실제 OCR 4개·운영 서버의 실제 롤백은 이번 검증에 포함하지 않았다.

## 2026-10-11 Codex 의미 검증 활성화

- 릴리스 / 소스: `semantic-auth-20261011` / `ae541d05c596cfd0681f20f11b59e181ddad2888`
- 이전 이미지: `paikp:reference-cfeb271-20261010-124704`
- 데이터 백업: `/opt/paikp/data-before-semantic-auth-20261011.tar.gz`
- 백업 SHA-256: `104a6139376f78c43940b3a73e00b8ce14aca10283522bf480732fc01b80345b`
- Compose 백업: `/opt/paikp/compose-before-semantic-auth-20261011.yaml`
- 인증 디렉터리: `/opt/paikp/codex-service` (0700, UID/GID 1000), 인증 파일 0600. 코드·이미지에 포함하지 않는다.

Compose는 인증 디렉터리를 `/home/node/.codex`에 연결하고 `CODEX_HOME`을 지정한다. `PAIKP_OFFLINE=false`, `PAIKP_CODEX_ENABLED=true`, `PAIKP_MODEL_ADAPTER=builtin`으로 의미 검증 연결을 활성화하고 기존 답변기는 유지한다. ChatGPT 로그인은 OpenAI API 키를 대신하지 않는다. API 예비 연결은 [설정 문서](../docs/CODEX_LUNA.md)에 따라 별도 등록한다. 복구 시 위 Compose 백업을 함께 복원해야 기존 오프라인 설정으로 돌아간다. 인증 자료는 애플리케이션 데이터 백업과 별도로 보호한다.

## 2026-10-11 실용 참고 자료팩 배포 기록

- 배포 시각: 2026-10-11 11:02:11 KST
- 릴리스 / 이미지: `practical-5ee51e6-20261011-014847` / `paikp:practical-5ee51e6-20261011-014847`
- 소스 커밋: `5ee51e6ff04ba5de8de33041e321d9b81d0306f3`
- 전송 파일 SHA-256: `821379365d22cb71361fa37708bf59eca91a435bc2610024eccf04d18ac7eaa9`
- 이전 이미지: `paikp:semantic-auth-20261011`
- 서버 manifest: `/opt/paikp/release-practical-5ee51e6-20261011-014847.json`
- 소스 백업: `/opt/paikp/app-before-practical-5ee51e6-20261011-014847`
- Compose 백업: `/opt/paikp/compose-before-practical-5ee51e6-20261011-014847.yaml`
- 데이터 백업: `/opt/paikp/data-before-practical-5ee51e6-20261011-014847.tar.gz`
- 데이터 백업 SHA-256: `c8a3051523d6a8d37ca0d26b4d63b8357231070d6a103fbb5b10c54d1c98a342`
- 이전 이미지 별칭: `paikp:before-practical-5ee51e6-20261011-014847`
- 공개 자산: `/assets/index-D21OBq-P.js`, `/assets/index-BMFQJpdy.css`
- 검사 결과: 121개 파일·881개 검사 통과, 생략 없음, 실제 OCR 포함
- 상세 기록: [실용 자료팩 운영 배포 기록](../docs/reviews/practical-packs-production-2026-10-11.json)

추가 팩 8개는 순서대로 15·20·20·20·20·20·25·30편이다. 신규 문서·Wiki 170개와 온톨로지 8개를 확인했다. 기존 문서/버전 483개·Wiki 482개·계정은 해시가 동일하며 실행 설정과 Codex 인증 마운트도 유지됐다. 운영 원문 누락은 없고 백업 검증은 정상이다. 로컬 개발 DB의 기존 테스트 테넌트 원문 누락 101건은 [로컬 설치 기록](../docs/reviews/practical-packs-local-2026-10-11.json)에 별도로 남겼으며 acme 원문 누락은 없다. 브라우저 직접 조작·실제 운영 롤백·새 외부 모델 호출은 수행하지 않았다.

## 2026-10-11 추가 기초 자료·읽기 안내 배포 기록

- 배포 시각: 2026-10-11 12:04:58 KST
- 릴리스 / 이미지: `expansion-087ca8c-20261011-024852` / `paikp:expansion-087ca8c-20261011-024852`
- 소스 커밋: `087ca8c5016bcf5db078b38801c833d5be3f59be`
- 전송 파일 SHA-256: `da2eb37d0e8a2ebcdec326311e370574f60f2a96ac587619cfb07252ded24558`
- 이전 이미지: `paikp:practical-5ee51e6-20261011-014847`
- 서버 manifest: `/opt/paikp/release-expansion-087ca8c-20261011-024852.json`
- 소스 백업: `/opt/paikp/app-before-expansion-087ca8c-20261011-024852`
- Compose 백업: `/opt/paikp/compose-before-expansion-087ca8c-20261011-024852.yaml`
- 데이터 백업: `/opt/paikp/data-before-expansion-087ca8c-20261011-024852.tar.gz`
- 데이터 백업 SHA-256: `46d6e2403cca7900dc80b7935d25dce8d68f2c27aa55bd92feae3e0b9dd6b8bf`
- 이전 이미지 별칭: `paikp:before-expansion-087ca8c-20261011-024852`
- 검사 결과: 121개 파일·882개 검사 통과, 생략 없음, 실제 OCR 포함
- 상세 기록: [추가 기초 자료 운영 배포 기록](../docs/reviews/expansion-packs-production-2026-10-11.json)

신규 문서·Wiki 85개와 온톨로지 5개, 읽기 안내의 40개 분야 간 링크·원문 참조 관계를 확인했다. 기존 문서/버전 653개·Wiki 652개·계정·실행 설정·Codex 인증 마운트를 보존했다. 운영 원문 누락은 없고 백업 검증도 정상이다. 로컬 개발 DB의 기존 테스트 테넌트 원문 누락은 [로컬 설치 기록](../docs/reviews/expansion-packs-local-2026-10-11.json)에 분리했다. 브라우저 직접 조작·실제 운영 롤백·새 외부 모델 호출은 수행하지 않았다. 안전 자료는 실제 사용 시 최신 공식 경보와 현장 안내를 확인한다.

## 2026-10-11 석학의 이론·사고방식 팩 배포 기록

- 배포 시각: 2026-10-11 12:44:12 KST
- 릴리스 / 이미지: `scholarly-e4f8d29-20261011-032631` / `paikp:scholarly-e4f8d29-20261011-032631`
- 소스 커밋: `e4f8d296e1ed075c1449b34e2f0372ee18e81023`
- 전송 파일 SHA-256: `a3b0ac5593f67bc7367d0ab6af06b96a7b6e29ece5343a6530940d9e5627346f`
- 이전 이미지: `paikp:expansion-087ca8c-20261011-024852`
- 서버 manifest: `/opt/paikp/release-scholarly-e4f8d29-20261011-032631.json`
- 소스 백업: `/opt/paikp/app-before-scholarly-e4f8d29-20261011-032631`
- Compose 백업: `/opt/paikp/compose-before-scholarly-e4f8d29-20261011-032631.yaml`
- 데이터 백업: `/opt/paikp/data-before-scholarly-e4f8d29-20261011-032631.tar.gz`
- 데이터 백업 SHA-256: `f3f247b3d52940c95d6ac87a19d6b7ce43774cf4dd81418f87266fa3b74128be`
- 이전 이미지 별칭: `paikp:before-scholarly-e4f8d29-20261011-032631`
- 검사 결과: 121개 파일·883개 검사 통과, 생략 없음, 실제 OCR 포함
- 상세 기록: [석학 팩 운영 배포 기록](../docs/reviews/scholarly-thinking-production-2026-10-11.json)

문서·Wiki 40개와 온톨로지 1개, 기초 자료 링크 10개를 확인했다. 기존 문서 738개·버전 738개·Wiki 737개·계정·실행 설정·Codex 인증 마운트를 보존했다. 운영 원문 누락은 없고 백업 검증도 정상이다. 로컬의 기존 테스트 테넌트 원문 누락은 [로컬 설치 기록](../docs/reviews/scholarly-thinking-local-2026-10-11.json)에 분리했다. 브라우저 직접 조작·실제 운영 롤백·새 외부 모델 호출은 수행하지 않았다. 자료별 직접 열람·검색 색인·후대 해석 범위는 [출처 색인](../docs/wiki/scholarly-thinking/SOURCES.md)에 있다.

## 2026-10-11 마케팅·심리·영상학·유튜브 제작 팩 배포 기록

- 배포 시각: 2026-10-11 14:08:56 KST
- 릴리스 / 이미지: `creator-d1abb81-20261011-044708` / `paikp:creator-d1abb81-20261011-044708`
- 소스 커밋: `d1abb813df7926ba26871663f39402c9cbaab587`
- 전송 파일 SHA-256: `ebb39009c59e187f48fa44c594f9ecfa6816c8c78fb5a29989d594b3a3e8e2fb`
- 이전 이미지: `paikp:scholarly-e4f8d29-20261011-032631`
- 서버 manifest: `/opt/paikp/release-creator-d1abb81-20261011-044708.json`
- 소스 백업: `/opt/paikp/app-before-creator-d1abb81-20261011-044708`
- Compose 백업: `/opt/paikp/compose-before-creator-d1abb81-20261011-044708.yaml`
- 데이터 백업: `/opt/paikp/data-before-creator-d1abb81-20261011-044708.tar.gz`
- 데이터 백업 SHA-256: `d674758e0540a1ee2032c86e8ede6c2bd8957907a6ea60bc8254342254e91374`
- 이전 이미지 별칭: `paikp:before-creator-d1abb81-20261011-044708`
- 검사 결과: 121개 파일·884개 검사 통과, 생략 없음, 실제 OCR 포함
- 상세 기록: [제작 관련 팩 운영 배포 기록](../docs/reviews/creator-packs-production-2026-10-11.json)

문서·Wiki 130개와 온톨로지 4개, 읽기 링크 95개를 확인했다. 기존 문서 778개·버전 778개·Wiki 777개·계정·실행 설정·Codex 인증 마운트를 보존했다. 운영 원문 누락은 없고 백업 검증도 정상이다. 로컬의 기존 테스트 테넌트 원문 누락은 [로컬 설치 기록](../docs/reviews/creator-packs-local-2026-10-11.json)에 분리했다. 브라우저 직접 조작·실제 채널 성과 실험·운영 롤백·새 외부 모델 호출은 수행하지 않았다. 최신 연구와 현재 공식 안내의 조사일은 2026-10-11이며, 자료별 열람 범위와 가상 적용 예시는 각 팩 출처 색인에 있다.

## 2026-10-11 인간 감정·관계 심리 팩 배포 기록

- 배포 시각: 2026-10-11 15:28:19 KST
- 릴리스 / 이미지: `emotion-47dc845-20261011-060252` / `paikp:emotion-47dc845-20261011-060252`
- 소스 커밋: `47dc845cfdda1b51129c93be4768338ea6bb7a83`
- 전송 파일 SHA-256: `1033c5963f2c61a6ef21e0622ee9597e615c9bbfb951ed09ab26d0f36a052586`
- 이전 이미지: `paikp:creator-d1abb81-20261011-044708`
- 서버 manifest: `/opt/paikp/release-emotion-47dc845-20261011-060252.json`
- 소스 백업: `/opt/paikp/app-before-emotion-47dc845-20261011-060252`
- Compose 백업: `/opt/paikp/compose-before-emotion-47dc845-20261011-060252.yaml`
- 데이터 백업: `/opt/paikp/data-before-emotion-47dc845-20261011-060252.tar.gz`
- 데이터 백업 SHA-256: `5b2e969ffe055011df3ffa3ba8f176e3dc3e10348d7d2d315ebd6c9bd0a63c46`
- 이전 이미지 별칭: `paikp:before-emotion-47dc845-20261011-060252`
- 검사 결과: 121개 파일·884개 검사 통과, 생략 없음, 실제 OCR 포함
- 상세 기록: [감정 팩 운영 배포 기록](../docs/reviews/human-emotion-production-2026-10-11.json)

문서·Wiki 40개, 온톨로지 1개, 읽기 링크 40개를 추가했다. 기존 문서 908개·버전 908개·Wiki 907개·계정·실행 설정·인증 마운트를 보존했다. 운영 원문 누락은 없고 백업 검증도 정상이다. 로컬의 기존 테스트 테넌트 원문 누락은 [로컬 설치 기록](../docs/reviews/human-emotion-local-2026-10-11.json)에 분리했다. 브라우저 직접 조작·개인적 또는 임상적 효과·운영 롤백·새 외부 모델 호출은 검사하지 않았다. 자료의 조사일과 실제 열람 범위는 [출처 색인](../docs/wiki/human-emotion/SOURCES.md)에 있다.

## 2026-10-11 투자 심리·기법·전략 팩 배포 기록

- 배포 시각: 2026-10-11 16:44:40 KST
- 릴리스 / 이미지: `investment-19c0196-20261011-072045` / `paikp:investment-19c0196-20261011-072045`
- 소스 커밋: `19c0196dba2217092fa3c2d3e66eef8b37bb7caf`
- 전송 파일 SHA-256: `69e8a99fe14e2e029a4abd2a29aaea8a63a2850389ec57592603c8728a81ca52`
- 이전 이미지: `paikp:emotion-47dc845-20261011-060252`
- 서버 manifest: `/opt/paikp/release-investment-19c0196-20261011-072045.json`
- 소스 백업: `/opt/paikp/app-before-investment-19c0196-20261011-072045`
- Compose 백업: `/opt/paikp/compose-before-investment-19c0196-20261011-072045.yaml`
- 데이터 백업: `/opt/paikp/data-before-investment-19c0196-20261011-072045.tar.gz`
- 데이터 백업 SHA-256: `11ec98c504bcc590b39e57a237a5f664116c970c49ee54b07d8c79a324bd443e`
- 이전 이미지 별칭: `paikp:before-investment-19c0196-20261011-072045`
- 검사 결과: 121개 파일·884개 검사 통과, 생략 없음, 실제 OCR 포함
- 상세 기록: [투자 팩 운영 배포 기록](../docs/reviews/investment-strategy-production-2026-10-11.json)

문서·Wiki 40개, 온톨로지 1개, 읽기 링크 40개를 추가했다. 기존 문서 948개·버전 948개·Wiki 947개·계정·설정·인증 마운트를 보존했다. 운영 원문 누락은 없고 백업 검증도 정상이다. 로컬의 기존 테스트 테넌트 누락은 [로컬 기록](../docs/reviews/investment-strategy-local-2026-10-11.json)에 분리했다. 실제 투자 백테스트·매매·개인 적합성·세금 계산·브라우저 직접 조작·실제 롤백·새 외부 모델 호출은 검사하지 않았다. 출처별 열람 범위는 [출처 색인](../docs/wiki/investment-strategy/SOURCES.md)에 기록했다.

## 2026-10-11 온톨로지 그래프 배포

- 릴리스 / 소스: `ontology-graph-20261011` / `531ea41d1299a2b172aa972384519400fa8f74e7`
- 이전 이미지: `paikp:investment-19c0196-20261011-072045`
- 데이터 백업: `/opt/paikp/data-before-ontology-graph-20261011.tar.gz`
- 백업 SHA-256: `15d83a1708b2ba864960d245a361796fab60d7d4de05051b3a0303d86febb6c7`
- Compose 백업: `/opt/paikp/compose-before-ontology-graph-20261011.yaml`
- 새 이미지와 이전 이미지 모두 백업 사본 기동·자료 해시 보존을 확인했다. 운영의 Codex 인증 마운트와 외부 모델·답변 설정은 변경하지 않았다.

## 2026-10-11 최소 비밀번호 10자 배포

- 릴리스 / 소스: `password-min10-20261011` / `e50a1949fcae8bcf18c95c3a8c07760c99e90f6c`
- 이전 이미지: `paikp:ontology-graph-20261011`
- 데이터 백업: `/opt/paikp/data-before-password-min10-20261011.tar.gz`
- 백업 SHA-256: `1789148d8310c813cd0989a83bb2c44eff8ea58b0f7713ac68885f676cb626ee`
- Compose 백업: `/opt/paikp/compose-before-password-min10-20261011.yaml`
- 기존 비밀번호·계정·자료·모델 설정은 유지했다. 실제 롤백과 전체 운영 사본 기동 검증은 이번 정책 변경에서 반복하지 않았다.

## 2026-10-16 출시 보완 배포

- 릴리스: `readiness-20261016-r5`, 코드: `fc03709561a87ff4ad6030a164bd206c3975458f`
- 이미지 ID: `sha256:1f0f02bc3ef1347c5079e2965351af0f92150ddc719dfe65251430d196718e2d`
- 서버 기록: `/opt/paikp/release-readiness-20261016-r5.json`
- 복구 자료: `/opt/paikp/data-before-readiness-20261016-r5.tar.gz`, `/opt/paikp/app-before-readiness-20261016-r5`, `/opt/paikp/compose-before-readiness-20261016-r5.yaml`
- 실제 이전 이미지: `paikp:before-readiness-20261016-r4`, 보존 별칭: `paikp:before-readiness-20261016-r5`
- 최초 배포 전 Compose의 이미지 태그와 실제 실행 이미지가 달랐으므로, 실제 이미지 ID로 보존한 위 별칭을 복구에 사용한다.
- 앱만 53.87초 교체했다. 기존 원문·버전 988개, Wiki 987개, 계정 3개와 환경파일을 보존했다.
- ClamAV는 사설 Compose 서비스 `clamav`/컨테이너 `paikp-clamav`로 관리한다. 검사기 장애 시 업로드는 503으로 차단한다.
- `paikp-backup.timer`가 매일 11:00 KST(02:00 UTC)에 최대 5분 지연을 두고 검증 백업을 만든다. 관리 표시가 있는 14일 초과 백업만 정리한다. 확인 당시 다음 실행은 2026-10-17 11:03:35 KST였다.
- Windows 복구 사본: `C:\Users\solus\AppData\Local\PAIKP\recovery\release-20261016`. DPAPI는 해당 Windows 계정과 장비에 의존한다.

`systemctl status paikp-backup.timer`, `journalctl -u paikp-backup.service -n 20`, `docker inspect --format '{{.State.Health.Status}}' paikp-clamav`로 운영 상태를 확인한다.

이번 자동 배포는 검증 실패 시 이전 이미지·소스·Compose로 돌아가면서 현재 데이터를 유지하도록 구성했다. 이전 이미지가 새 스키마의 격리 사본을 읽는 것도 확인했다. 다른 스키마 변경의 되돌리기는 호환성을 다시 검증하고, 불가능하면 위 6절의 데이터 복원을 사용한다. 데이터 복원 전에 배포 이후 쓰기를 별도로 보존한다.

공개 경로를 Python으로 검사할 때는 `User-Agent: PAIKP-Release-Verification/1.0`을 명시한다. 기본 urllib 식별자는 Cloudflare 1010/403으로 차단됐다. 이 경우 보안 정책을 끄지 말고 외부 클라이언트와 서버의 loopback 응답을 각각 확인한다. 정적 파일은 컨테이너의 `/app/dist/web/index.html`과 `/app/dist/web/assets/`에 있다.

출시 보완 이전 소스로 되돌리는 경우 `deploy/scheduled-backup.py`와 `dist-server/server/backup-cli.js`가 있는지 먼저 확인한다. 호환되는 백업 실행 파일이 없으면 `systemctl disable --now paikp-backup.timer`로 스케줄을 중지하고 일관된 수동 백업을 유지한다. 새 소스로 복귀한 뒤 백업 서비스의 성공을 확인하고 타이머를 다시 활성화한다.
