// electron-builder가 서명하기 전에 Electron의 "다른 코드로 실행하기" 통로를 끈다.
// 열려 있으면 이 Mac의 아무 프로그램이나 ELECTRON_RUN_AS_NODE=1로 HackMac의 신원(과 macOS 권한)을 쓸 수 있다.
const path = require('node:path');

module.exports = async ({ appOutDir, packager }) => {
  const { flipFuses, FuseVersion, FuseV1Options } = await import('@electron/fuses');
  await flipFuses(path.join(appOutDir, `${packager.appInfo.productFilename}.app`), {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });
};
