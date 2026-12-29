# HackMac 능력 목록 (HackMac 2.x)

HackMac 앱은 **이 목록에 있는 것과 macOS 기본 도구만** 쓴다. 앱이 자기 네이티브 코드나 오픈소스 패키지를 가져오지 않는다. 목록에 없는 것이 꼭 필요하면 "HackMac에 아직 그 능력이 없음"이다.

## 앱이 도는 방식(트리거)

| 트리거 | 하는 일 |
|---|---|
| `hotkey` | 전역 단축키를 누르면 스크립트를 1회 실행. 키 조합은 앱이 고르지 않고 HackMac이 빈 자리(⌥1…⌥0, ⌥⇧1…)를 배정한다 |
| `resident` | 켜져 있는 동안 계속 도는 스크립트 하나(앱당 하나). `heartbeat`초 안에 표준 출력으로 `HACKMAC_HEARTBEAT` 한 줄을 보내야 한다. 죽으면 1초·5초·30초 뒤 다시 띄우고, 10분에 5번 죽으면 끈다 |
| `schedule` | `cron`(5칸, 분 시 일 월 요일) 또는 `every`(초)마다 1회 실행 |
| `login` | HackMac이 뜰 때 1회 실행 |
| `action` | 메뉴바 메뉴에서 항목을 누르면 1회 실행(앱당 하나). 무엇을 눌렀는지는 `$HACKMAC_ACTION`으로 받는다 |

1회 실행은 5분 안에 끝나야 한다(사용자 응답 시간 포함).

## 능력

| 능력 | 버전 | 쓰는 법 |
|---|---|---|
| `popup` | 2 | `"$HACKMAC_POPUP" select\|prompt\|confirm\|date ...` — HackMac 디자인의 선택·입력·확인·날짜 창. 값은 표준 출력, 취소는 종료 코드 1 |
| `tray` | 1 | `"$HACKMAC_TRAY" set ...` — 메뉴바에 이 앱의 아이콘·짧은 글자를 늘 띄우고, 누르면 메뉴가 열린다. 앱당 하나 |
| `mac` | 1 | `"$HACKMAC_MAC" find\|press\|set\|key\|read ...` — 다른 앱의 화면에서 버튼·입력칸을 찾아 누르고, 글을 넣고, 창의 글자를 읽는다(OCR). **macOS 15 이상** |

`popup` 사용법:

```
"$HACKMAC_POPUP" select  --title T --prompt P --ok O --cancel C [--default D] -- 항목1 항목2 ...
"$HACKMAC_POPUP" prompt  --title T --prompt P --ok O --cancel C [--default D]
"$HACKMAC_POPUP" confirm --title T --prompt P --ok O --cancel C      (취소 버튼 없이 알리기만: --cancel "")
"$HACKMAC_POPUP" date    --title T --prompt P --ok O --cancel C [--default YYYY-MM-DD] [-- 점찍을날짜 ...]
```

`select`에 더 줄 수 있는 것(`capabilities`에 `"popup": ">=2"`):

- `--multi`: 여러 개를 체크해서 고른다. 고른 것이 목록 순서로 한 줄에 하나씩 나온다. `--default`를 여러 번 주면 미리 체크된다. 미리 체크한 것이 있으면 전부 풀고 끝낼 수 있고, 그때는 출력 없이 종료 코드 0이다(취소는 1).
- `--index`: 라벨 대신 몇 번째 항목인지(1부터)를 준다. 이름이 같은 항목이 있을 수 있으면 꼭 쓴다. zsh 배열도 1부터라 `${ids[$n]}`로 바로 찾는다.

```
picked=$("$HACKMAC_POPUP" select --multi --index --title "서버 종료" --prompt "어떤 서버를 종료할까요?" --ok 종료 --cancel 취소 -- "${labels[@]}") || exit 0
for n in ${(f)picked}; do echo "종료: ${ids[$n]}"; done
```

줄마다 버튼을 넣는 것은 못 한다. 여러 개를 고른 뒤 할 일을 `select`로 한 번 더 묻거나, 줄마다 할 일이 필요하면 `tray`의 하위 메뉴를 쓴다.

`tray` 사용법:

```
"$HACKMAC_TRAY" set [--icon 📈] [--title "71,500 ▲1.2%"] [--tooltip T] [메뉴…]
    --item ID "글자"                누르면 action 트리거의 스크립트가 $HACKMAC_ACTION=ID로 돈다
    --info "글자"                   누를 수 없는 안내 줄
    --separator                     가르는 줄
    --submenu "글자" 항목… --end    하위 메뉴(한 단계). 목록의 줄마다 할 일을 붙일 때 쓴다
"$HACKMAC_TRAY" clear
```

- 앱을 켜면 앱 아이콘이 먼저 뜨고, 끄면 사라진다. 메뉴 맨 아래의 앱 이름·갱신 시각·"HackMac 열기"는 HackMac이 붙인다.
- `set`은 늘 전체를 바꾼다. 메뉴를 빼고 부르면 메뉴도 비워진다.
- 값을 계속 새로 보여 주려면 `resident`나 `schedule`이 `set`을 부른다. 1분보다 자주 바뀌어야 하면 `resident`.
- 글자는 20자, 메뉴는 한 층에 30줄까지. 넘치면 잘린다. 아이콘은 이모지 하나. 그림 파일·색·글꼴은 못 바꾼다.
- 메뉴 안에 입력칸·체크박스는 못 넣는다. 검색처럼 글자를 받아야 하면 항목을 눌렀을 때 `popup`을 띄운다.
- 여러 값을 번갈아 보여 주는 것은 `resident`가 몇 초마다 `set`을 부르면 된다.

`mac` 사용법(결과는 JSON. `--app`은 번들 id):

```
"$HACKMAC_MAC" windows [--app A]                       창 목록
"$HACKMAC_MAC" find  --app A [--role button] [--title "저장"] [--contains "저"] [--window "창 제목"] [--limit N] [--id]
"$HACKMAC_MAC" wait  --app A …(find와 같음) [--timeout 초] [--gone]    나타날(사라질) 때까지 기다린다
"$HACKMAC_MAC" press 번호            누르기          "$HACKMAC_MAC" set 번호 "글"     입력칸 채우기
"$HACKMAC_MAC" front --app A         맨 앞으로       "$HACKMAC_MAC" key --app A cmd+s 단축키(맨 앞일 때만)
"$HACKMAC_MAC" type  --app A "글"    글자 치기(맨 앞일 때만)
"$HACKMAC_MAC" read  --app A [--text]                  창을 찍어 글자와 자리를 읽는다
"$HACKMAC_MAC" click --app A --x N --y N               창 왼쪽 위에서 잰 자리를 누른다
```

- `--id`를 붙이면 찾은 첫 번호만, `--text`를 붙이면 글자만 한 줄씩 나온다. 종료 코드: 0 됨 · 1 못 찾음/못 함 · 2 잘못 부름 · 3 허락·권한 없음 · 4 사용자가 멈춤.
- `find`·`press`를 먼저 쓰고, 안 되면 `read`로 글자를 찾아 `click`한다. 좌표를 코드에 박지 않는다.
- 대상 앱은 켜져 있어야 한다. `open -b 번들id`로 켜고 `wait`로 기다린다.
- 대상을 선언에 하나씩 적는다: 누르기·글 넣기는 `permissions.control`, `read`는 `permissions.screen`. 켤 때 사용자가 허락하고, 처음 한 번은 손쉬운 사용(과 화면 기록) 권한을 켜야 한다. "모든 앱"은 안 된다.
- **안 되는 대상**: 시스템 설정, 암호 관리 앱, 터미널류, 단축어·자동화 앱, HackMac. 암호칸은 읽지도 채우지도 않는다.
- 조작은 한 번에 앱 하나만 한다. 사용자는 ⌃⌥⎋로 언제든 멈춘다.
- AppleScript 명령이 있는 앱(미리알림·메모·Finder 등)은 그쪽이 더 튼튼하다. `mac`은 그런 명령이 없을 때 쓴다.

```
open -b com.example.app
id=$("$HACKMAC_MAC" wait --app com.example.app --role button --title "내보내기" --timeout 10 --id) || { echo "내보내기 버튼을 못 찾음"; exit 1; }
"$HACKMAC_MAC" press "$id"
```

## 스크립트가 받는 환경

- `$HACKMAC_APP_DIR` 앱 패키지 폴더(읽기 전용으로 취급), `$HACKMAC_DATA_DIR` 앱 데이터 폴더(여기에만 쓴다)
- `$HACKMAC_SETTING_<KEY>` 사용자 설정값(선언의 `settings`), `$HACKMAC_SECRET_<KEY>` 비밀값(API 키 등, 선언의 `secrets`)
- 표준 출력·오류는 실행마다 로그 파일에 자동으로 남는다. 판단 지점마다 `echo`(AppleScript는 `log`)로 남긴다

## macOS 기본 도구 (믿을 수 있는 것)

`zsh`, `osascript`(AppleScript·JXA), `curl`, `plutil`, `defaults`, `sqlite3`, `sed`/`awk`/`grep`, `date`, `open`, `pbcopy`/`pbpaste`, `say`, `afplay`, `screencapture`, `mdfind`, `shortcuts`(단축어 앱 실행), `jq`는 **없다**(macOS 15부터 `/usr/bin/jq`가 있으나 그 전 버전엔 없다 — JSON은 `plutil -extract` 또는 JXA로 읽는다).

**쓸 수 없는 것**: `brew`, `npm`/`node`, `python3`(Xcode 도구가 없으면 설치 창이 뜬다), `git`, `pip`, `ruby` 등. `sudo`도 안 된다.

## 할 수 있는 일의 예

- 알림 배너: `osascript -e 'display notification "본문" with title "제목"'`(대화창이 아니라 배너라 popup 규칙 대상이 아님)
- Apple 앱 자동화: 미리알림·캘린더·메모·Finder·Music·Safari 등 `tell application "…"`(처음 쓸 때 macOS 권한 승인 창이 뜬다 — 선언의 `permissions.automation`에 적는다)
- 웹에서 데이터 받기: `curl`(선언의 `permissions.network`에 주소를 적는다)
- 파일·클립보드·화면 캡처·소리·말하기·단축어 실행
- 다른 앱의 버튼 누르기·글 넣기·단축키 치기·화면 글자 읽기: 능력 `mac`. `System Events`의 `keystroke`·`click`은 **안 된다**(HackMac에는 손쉬운 사용 권한이 없다)

## 아직 없는 것(지금은 만들 수 없다)

- 화면 위에 떠 있는 사용자 정의 창·위젯(팝업 4종과 메뉴바 메뉴 말고는 없음)
- 선언하지 않은 앱이나 화면 전체를 읽고 누르기, 마우스 끌기
- 그림 파일의 글자 읽기(OCR은 `mac`의 `read`로 앱 창만), PDF 내용 읽기, 앱 실행 중의 AI 호출
