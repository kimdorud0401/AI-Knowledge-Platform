# 알려진 문제: Solaris 11 OUI 창이 표시되지 않거나 로케일 문자가 깨짐

**사례 유형:** Oracle 공개 Release Notes의 설치 문제와 우회 방법입니다.

## OUI 화면 미표시

Solaris 11에서 11.2.0.3 OUI가 뜨지 않는 알려진 문제에 대해 Oracle Release Notes는 설치를 실행하는 터미널의 `AWT_TOOLKIT=XToolkit` 설정을 workaround로 기재합니다. 먼저 DISPLAY/X11 세션, 폰트·Java 런타임, OUI 설치 로그, 패키지/아키텍처를 검사합니다. headless/silent 설치라면 GUI workaround가 필요하지 않을 수 있습니다.

```sh
export AWT_TOOLKIT=XToolkit
./runInstaller
```

Solaris/GI patch README가 다른 요구를 하면 그 지침을 우선하고, 다른 Java 프로그램 전체에 무심코 전역 적용하지 않습니다.

## 일본어 로케일 화면 문자 문제

Oracle 11.2.0.4 Solaris 릴리스 노트는 `ja_JP.eucJP` 또는 `ja_JP.pck`에서 OUI에 불필요 문자가 나타날 수 있다고 설명하며, 설치 실행 셸에서 `LANG=ja_JP.UTF8` 또는 English locale을 workaround로 제시합니다. C locale, terminal encoding, font availability와 OUI 로그도 비교합니다.

```sh
export LANG=ja_JP.UTF8
./runInstaller
```

## 출처

- [Oracle Database 11.2.0.4 Solaris Release Notes §6.2.2, §7.2.1](https://docs.oracle.com/cd/E11882_01/relnotes.112/e23559/ssdbn.htm)
- [Solaris Grid Infrastructure 설치 안내](https://docs.oracle.com/cd/E11882_01/install.112/e47805.pdf)

