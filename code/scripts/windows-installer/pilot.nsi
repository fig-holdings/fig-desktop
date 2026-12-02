Unicode true
RequestExecutionLevel user
Name "Fig Desktop ${FIG_VERSION}"
OutFile "${FIG_OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\Fig Desktop"
SetCompressor /SOLID lzma
VIProductVersion "${FIG_VERSION}.0"
VIAddVersionKey /LANG=2052 "ProductName" "Fig Desktop"
VIAddVersionKey /LANG=2052 "FileDescription" "Fig Desktop 安装程序"
VIAddVersionKey /LANG=2052 "FileVersion" "${FIG_VERSION}"
VIAddVersionKey /LANG=2052 "ProductVersion" "${FIG_VERSION}"
VIAddVersionKey /LANG=2052 "CompanyName" "FIG Holdings Limited"
VIAddVersionKey /LANG=2052 "LegalCopyright" "FIG Holdings Limited"

!include "LogicLib.nsh"
!include "MUI2.nsh"
!include "WinVer.nsh"
!include "x64.nsh"

!define INSTALL_DIR "$LOCALAPPDATA\Programs\Fig Desktop"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\FIG.FigDesktop"
!define SHORTCUT "$SMPROGRAMS\Fig Desktop.lnk"
!define MAIN_EXE "Fig Desktop.exe"
!define UNINSTALL_EXE "Uninstall.exe"
!define MUI_ABORTWARNING
!define MUI_ICON "${FIG_ICON}"
!define MUI_UNICON "${FIG_ICON}"

Var Stage

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

!macro StopWithError message
  MessageBox MB_OK|MB_ICONSTOP "${message}" /SD IDOK
  SetErrorLevel 2
  Abort
!macroend

!macro Initialize
  SetShellVarContext current
  SetRegView 64
  System::Call 'kernel32::CreateMutexW(p 0, i 1, w "Local\FIG.FigDesktop.Setup") p.r0 ?e'
  Pop $1
  ${If} $0 == 0
  ${OrIf} $1 == 183
    !insertmacro StopWithError "已有 Fig Desktop 安装或卸载正在运行。请结束后重试。"
  ${EndIf}
!macroend

Function .onInit
  ${IfNot} ${IsNativeAMD64}
  ${OrIfNot} ${AtLeastWin11}
    !insertmacro StopWithError "这个试点安装包需要 Windows 11 x64。"
  ${EndIf}
  !insertmacro Initialize
  StrCpy $INSTDIR "${INSTALL_DIR}"
  ReadRegStr $0 HKCU "${UNINSTALL_KEY}" "InstallLocation"
  ${If} $0 != ""
  ${OrIf} ${FileExists} "$INSTDIR"
  ${OrIf} ${FileExists} "${SHORTCUT}"
    !insertmacro StopWithError "已有 Fig Desktop 安装或同名目录、快捷方式。请先卸载已有版本或移走冲突项。"
  ${EndIf}
FunctionEnd

Section "Fig Desktop"
  ClearErrors
  CreateDirectory "$LOCALAPPDATA\Programs"
  GetTempFileName $Stage "$LOCALAPPDATA\Programs"
  IfErrors installFailed
  Delete "$Stage"
  IfErrors installFailed
  CreateDirectory "$Stage"
  IfErrors installFailed

  SetOutPath "$Stage"
  IfErrors removeStage
  File /r "${FIG_PAYLOAD_DIR}/*"
  IfErrors removeStage
  WriteUninstaller "$Stage\${UNINSTALL_EXE}"
  IfErrors removeStage
  SetOutPath "$LOCALAPPDATA\Programs"
  IfErrors removeStage
  Rename "$Stage" "$INSTDIR"
  IfErrors removeStage

  SetOutPath "$INSTDIR"
  CreateShortcut "${SHORTCUT}" "$INSTDIR\${MAIN_EXE}"
  IfErrors removeInstallation
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "Fig Desktop"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${FIG_VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "FIG Holdings Limited"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\${MAIN_EXE}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '$\"$INSTDIR\${UNINSTALL_EXE}$\"'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
  IfErrors removeInstallation finished

removeInstallation:
  SetOutPath "$LOCALAPPDATA\Programs"
  Delete "${SHORTCUT}"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  StrCpy $Stage "$INSTDIR"
removeStage:
  SetOutPath "$LOCALAPPDATA\Programs"
  RMDir /r "$Stage"
installFailed:
  !insertmacro StopWithError "安装未完成。请检查磁盘空间和当前用户的目录权限后重试。"
finished:
SectionEnd

Function un.onInit
  !insertmacro Initialize
  ReadRegStr $0 HKCU "${UNINSTALL_KEY}" "InstallLocation"
  ${If} $INSTDIR != "${INSTALL_DIR}"
  ${OrIf} $0 != "$INSTDIR"
    !insertmacro StopWithError "当前 Windows 用户找不到对应的 Fig Desktop 安装。"
  ${EndIf}
FunctionEnd

!macro RemoveInstalledFile path
  IfFileExists "${path}" 0 +2
  Delete "${path}"
!macroend

Section "Uninstall"
  SetOutPath "$LOCALAPPDATA\Programs"
  ClearErrors
  !insertmacro RemoveInstalledFile "$INSTDIR\${MAIN_EXE}"
  IfErrors uninstallFailed

  !include "${FIG_REMOVE_PAYLOAD}"
  ClearErrors
  !insertmacro RemoveInstalledFile "${SHORTCUT}"
  IfErrors uninstallFailed
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  IfErrors uninstallFailed
  Delete "$INSTDIR\${UNINSTALL_EXE}"
  RMDir "$INSTDIR"
  Goto uninstallFinished

uninstallFailed:
  !insertmacro StopWithError "卸载未完成。请退出 Fig Desktop 后重试。"
uninstallFinished:
SectionEnd
