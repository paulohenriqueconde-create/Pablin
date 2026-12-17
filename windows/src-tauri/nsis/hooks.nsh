; Installer and uninstaller hooks for Pablin's per-user NSIS package.

!define COUCOU_UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Coucou"

!macro NSIS_HOOK_PREINSTALL
  Call RemoveLegacyCoucou
!macroend

Function RemoveLegacyCoucou
  Push $0
  Push $1
  Push $2
  Push $3

  ReadRegStr $0 HKCU "${COUCOU_UNINSTALL_KEY}" "DisplayName"
  StrCmp $0 "Coucou" 0 done

  ReadRegStr $0 HKCU "${COUCOU_UNINSTALL_KEY}" "InstallLocation"
  ReadRegStr $1 HKCU "${COUCOU_UNINSTALL_KEY}" "UninstallString"
  ; Tauri records the directory with quotes. Use the path only, never the
  ; command stored in the registry, to construct the uninstall invocation.
  StrCpy $2 $0 1
  StrCmp $2 '"' 0 check_path
  StrCpy $2 $0 1 -1
  StrCmp $2 '"' 0 invalid
  StrCpy $0 $0 -1 1

  check_path:
  StrCpy $2 $0 2 1
  StrCmp $2 ":\" 0 invalid
  StrCmp $1 '"$0\uninstall.exe"' check_files
  StrCmp $1 "$0\uninstall.exe" 0 invalid

  check_files:
  IfFileExists "$0\uninstall.exe" 0 invalid
  ClearErrors
  GetFullPathName $2 "$0\."
  IfErrors invalid
  GetFullPathName $3 "$INSTDIR\."
  IfErrors failed
  StrLen $1 "$2\"
  StrCpy $3 "$3\" $1
  StrCmp $3 "$2\" overlap

  DetailPrint "Removendo a instalação anterior do Coucou..."
  ; Silent mode uses the default that keeps user data. Keep _?= last so
  ; ExecWait waits for the actual uninstaller, even for a path with spaces.
  ClearErrors
  ExecWait '"$0\uninstall.exe" /S _?=$0' $1
  IfErrors failed
  StrCmp $1 "0" 0 failed
  ReadRegStr $1 HKCU "${COUCOU_UNINSTALL_KEY}" "UninstallString"
  StrCmp $1 "" 0 failed
  IfFileExists "$0\coucou.exe" failed

  ; _?= runs the uninstaller in place. It can remain locked until ExecWait.
  Delete "$0\uninstall.exe"
  RMDir "$0"
  DetailPrint "Coucou removido. Instalando o Pablin..."

  done:
  ClearErrors
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  Return

  invalid:
  Abort "Não foi possível localizar o desinstalador do Coucou. Remova o Coucou em Aplicativos instalados e tente novamente."

  overlap:
  Abort "Escolha uma pasta separada para instalar o Pablin. A pasta selecionada pertence à instalação anterior do Coucou."

  failed:
  Abort "Não foi possível remover o Coucou. Feche o aplicativo e tente executar o instalador do Pablin novamente."
FunctionEnd

; Legacy runtime files that are recreated at launch.
;
; The app stages coucou-hook.exe into %LOCALAPPDATA%\Coucou\bin at launch, so the
; installer never recorded it and the default uninstaller leaves it behind. The
; inbox and the log live in the same place and are ours too.
;
; Claude Code's own settings.json is deliberately NOT touched here: it belongs to
; the user, it may contain hooks from other tools, and rewriting somebody's
; config from an uninstaller with no diff and no consent is exactly what the rest
; of this app goes out of its way not to do. A relay that is gone exits 0 without
; printing anything, so a leftover entry costs nothing beyond a dead path.

!macro NSIS_HOOK_PREUNINSTALL
  RMDir /r "$LOCALAPPDATA\Coucou\bin"
  RMDir /r "$LOCALAPPDATA\Coucou\inbox"
  Delete "$LOCALAPPDATA\Coucou\coucou.log"
!macroend
