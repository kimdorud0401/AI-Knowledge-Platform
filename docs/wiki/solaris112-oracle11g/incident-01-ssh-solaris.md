# 알려진 문제: Solaris 11에서 GI 설치 passwordless SSH 실패

**사례 유형:** Oracle 11.2.0.3/11.2.0.4 Release Notes에 기재된 알려진 설치 문제. 고객 사고 기록을 재현한 보고서는 아닙니다.

## 증상과 영향

GI 설치 사전 점검 또는 SSH equivalence 구성이 Solaris 11에서 실패하여 노드 간 무인 접속 검증이 되지 않습니다. Oracle 11.2.0.3 x86-64 문서는 SSH 서버 cipher 순서 관련 workaround를, Solaris SPARC는 수동으로 SSH 연결을 설정하라고 적습니다. 이를 모든 Solaris 11.2/11g patch 조합에 무조건 적용하지 않습니다.

## 확인

각 Oracle 설치 소유자로 양방향 SSH를 테스트하고, 실제 사용하는 public/private host name, DNS/hosts, user home·`.ssh` 권한, sshd server/client cipher 협상을 확인합니다. 설치 매체의 Release Notes가 11.2.0.3/0.4 중 무엇인지와 정확한 OS architecture를 확인합니다.

## 조치

공식 릴리스 노트의 플랫폼별 절차를 적용합니다. 해당 11.2.0.3 x86-64 설명은 `/etc/ssh/sshd_config`에서 CTR/AES cipher 순서를 CBC 앞에 두는 예와 `svcadm restart ssh`를 제시합니다. 서버의 현재 암호 정책과 보안 기준에 위배되는 구식 cipher를 추가하지 말고, 현대 정책에서 허용되는 대안과 MOS 패치를 검토합니다. SPARC는 각 노드 계정에서 매뉴얼 방식의 키 신뢰를 구성한 뒤 CVU SSH 검사로 재검증합니다.

변경 전 설정을 보관하고 SSH 관리 연결이 유지되는지 확인합니다. 인증 범위를 넓히기 위해 root password login이나 약한 암호 알고리즘을 전역 허용하지 않습니다.

## 검증·롤백

두 노드 사이에서 암호 입력 없이 양방향 접속되는지, CVU 검사와 기존 관리 SSH 연결, SSH 보안 정책이 정상인지 확인합니다. 인증이 실패하거나 cipher policy 위반 시 보존한 sshd 설정으로 복원하고 서비스 설정 검사 후 재시작합니다.

## 출처

- [Oracle Database 11.2.0.4 Solaris Release Notes §7.2.2](https://docs.oracle.com/cd/E11882_01/relnotes.112/e23559/ssdbn.htm)

