#!/bin/zsh
# 앱 아이콘을 만든다. 원본은 build/AppIcon.icon 하나이고 Xcode의 Icon Composer로 열어 고친다. 고친 뒤 이걸 돌리고 결과를 커밋한다.
#   build/Assets.car  macOS 26 이상: 유리 질감과 다크·틴트 모양(Info.plist의 CFBundleIconName이 가리킨다)
#   build/icon.icns   그 아래 macOS와 dmg. 시스템이 여백을 안 넣어 주므로 1024 중 824로 줄여 넣는다
set -eu
cd "${0:A:h}"
icon="$PWD/AppIcon.icon" # 두 도구 모두 상대 경로를 제자리에서 찾지 못한다
ictool="$(dirname "$(xcode-select -p)")/Applications/Icon Composer.app/Contents/Executables/ictool"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

xcrun actool "$icon" --compile "$tmp" --platform macosx --minimum-deployment-target 11.0 \
  --app-icon AppIcon --output-partial-info-plist "$tmp/p.plist" >/dev/null
cp "$tmp/Assets.car" Assets.car

mkdir "$tmp/icon.iconset"
for size in 16 32 128 256 512; do
  for scale in 1 2; do
    px=$((size * scale)); inner=$(( (px * 824 + 512) / 1024 )); inner=$((inner + inner % 2))
    name="icon_${size}x${size}$([[ $scale == 2 ]] && echo @2x || true).png"
    "$ictool" "$icon" --export-image --output-file "$tmp/i.png" --platform macOS --rendition Default --width $inner --height $inner --scale 1 >/dev/null
    sips -p $px $px "$tmp/i.png" --out "$tmp/icon.iconset/$name" >/dev/null
  done
done
iconutil -c icns "$tmp/icon.iconset" -o icon.icns
cp "$tmp/icon.iconset/icon_512x512.png" icon.png
