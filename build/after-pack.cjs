// electron-builder가 서명하기 전에 하는 일 둘.
// 1. Electron의 "다른 코드로 실행하기" 통로를 끈다. 열려 있으면 이 Mac의 아무 프로그램이나 ELECTRON_RUN_AS_NODE=1로
//    HackMac의 신원(과 macOS 권한)을 쓸 수 있다.
// 2. 조작 도우미에 직접 서명한다. electron-builder에 맡기면 HackMac의 권한 항목까지 붙는다(package.json의 signIgnore와 짝).
const path = require('node:path');
const { execFileSync } = require('node:child_process');

module.exports = async ({ appOutDir, packager }) => {
  const app = path.join(appOutDir, `${packager.appInfo.productFilename}.app`);
  const { flipFuses, FuseVersion, FuseV1Options } = await import('@electron/fuses');
  await flipFuses(app, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });
  execFileSync('/usr/bin/codesign', ['--force', '--options', 'runtime', '--timestamp', '--sign', 'Developer ID Application: Imagine Furtures Co.,Ltd. (493CJL5C9A)',
    path.join(app, 'Contents/Library/Helpers/HackMac Control.app')], { stdio: 'inherit' });
};
