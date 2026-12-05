Unicode true
RequestExecutionLevel user
ManifestDPIAware true
SetCompressor lzma
; The executable carries an appended ZIP verified by tar during extraction.
CRCCheck off

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"
!include "payload.nsh"

!define PRODUCT "Callflow Studio"
!define STUDIO_EXE "Callflow Studio.exe"
!define UNINSTALLER "Uninstall Callflow Studio.exe"
!define ARP "Software\Microsoft\Windows\CurrentVersion\Uninstall\CallflowStudio"

Name "${PRODUCT}"
OutFile "${INSTALLER_OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\Callflow Studio"
VIProductVersion "${PRODUCT_VERSION}.0"
VIAddVersionKey /LANG=1033 "ProductName" "${PRODUCT}"
VIAddVersionKey /LANG=1033 "FileDescription" "${PRODUCT} Setup"
VIAddVersionKey /LANG=1033 "FileVersion" "${PRODUCT_VERSION}"
VIAddVersionKey /LANG=1033 "ProductVersion" "${PRODUCT_VERSION}"
VIAddVersionKey /LANG=1033 "LegalCopyright" "See the Callflow Studio project license."
ShowInstDetails show
ShowUninstDetails show

!define MUI_ABORTWARNING
!define MUI_DIRECTORYPAGE_TEXT_TOP "Choose a folder for the program files. Studio lets you select a separate project folder after installation."
!define MUI_FINISHPAGE_RUN "$INSTDIR\${STUDIO_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "Open Callflow Studio"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "${STUDIO_PROJECT_LICENSE}"
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE ValidateDirectory
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Function .onInit
  SetShellVarContext current
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP|MB_OK "Callflow Studio requires 64-bit Windows."
    Abort
  ${EndIf}
  ReadRegStr $0 HKCU "${ARP}" "InstallLocation"
  ${If} $0 != ""
    MessageBox MB_ICONSTOP|MB_OK "Uninstall the existing copy in Windows Settings before installing this version. Your projects and app data are kept."
    Abort
  ${EndIf}
FunctionEnd

Function ValidateDirectory
  ; Resolve a new directory as well as an existing one.
  System::Call 'kernel32::GetFullPathNameW(w "$INSTDIR", i ${NSIS_MAX_STRLEN}, w .r3, p 0) i.r0'
  ${If} $0 == 0
  ${OrIf} $0 >= ${NSIS_MAX_STRLEN}
    MessageBox MB_ICONSTOP|MB_OK "Choose a valid program folder." /SD IDOK
    Abort
  ${EndIf}
  StrCpy $INSTDIR $3
  StrLen $0 "$INSTDIR"
  ${If} $0 > ${INSTALL_DIRECTORY_LIMIT}
    MessageBox MB_ICONSTOP|MB_OK "Choose a shorter program folder so Windows can open every installed file." /SD IDOK
    Abort
  ${EndIf}
  StrCpy $0 "$INSTDIR" 2 1
  ${If} $0 != ":\"
    MessageBox MB_ICONSTOP|MB_OK "Choose a folder on a local Windows drive." /SD IDOK
    Abort
  ${EndIf}
  ; A new installation folder may not exist yet. Query the drive root.
  StrCpy $0 "$INSTDIR" 3
  System::Call 'kernel32::GetDiskFreeSpaceExW(w "$0", *l .r1, p 0, p 0) i.r2'
  ${If} $2 == 0
    MessageBox MB_ICONSTOP|MB_OK "Setup could not read the space available on this drive." /SD IDOK
    Abort
  ${EndIf}
  System::Int64Op $1 < ${PAYLOAD_SIZE_BYTES}
  Pop $2
  ${If} $2 == 1
    MessageBox MB_ICONSTOP|MB_OK "Callflow Studio needs at least ${PAYLOAD_SIZE_MIB} MB of free space on the program drive." /SD IDOK
    Abort
  ${EndIf}
  System::Call 'kernel32::GetFullPathNameW(w "$LOCALAPPDATA\CallflowStudio", i ${NSIS_MAX_STRLEN}, w .r0, p 0)'
  System::Call 'shlwapi::PathIsPrefixW(w "$0", w "$INSTDIR") i.r1'
  System::Call 'shlwapi::PathIsPrefixW(w "$INSTDIR", w "$0") i.r2'
  ${If} $1 != 0
  ${OrIf} $2 != 0
    MessageBox MB_ICONSTOP|MB_OK "Choose a program folder separate from Callflow Studio's app data." /SD IDOK
    Abort
  ${EndIf}
  ClearErrors
  FindFirst $0 $1 "$INSTDIR\*"
  IfErrors directory_ok
  directory_entry:
    StrCmp $1 "." next_directory_entry
    StrCmp $1 ".." next_directory_entry
    FindClose $0
    MessageBox MB_ICONSTOP|MB_OK "Choose an empty program folder or enter a new folder name." /SD IDOK
    Abort
  next_directory_entry:
    ClearErrors
    FindNext $0 $1
    IfErrors directory_end directory_entry
  directory_end:
    FindClose $0
  directory_ok:
  ClearErrors
FunctionEnd

Section "Callflow Studio" Studio
  SectionIn RO
  AddSize ${PAYLOAD_SIZE_KIB}
  Call ValidateDirectory
  ${DisableX64FSRedirection}
  IfFileExists "$SYSDIR\tar.exe" system_tar_available
  ${EnableX64FSRedirection}
  SetErrorLevel 1
  MessageBox MB_ICONSTOP|MB_OK "Setup requires the archive tool that comes with current versions of Windows 10 and Windows 11." /SD IDOK
  Abort
  system_tar_available:
  ${EnableX64FSRedirection}
  ClearErrors
  SetOutPath "$INSTDIR"
  ${If} ${Errors}
    Goto install_failed
  ${EndIf}
  DetailPrint "Extracting Callflow Studio. This can take a few minutes."
  ${DisableX64FSRedirection}
  nsExec::Exec '"$SYSDIR\tar.exe" -xf "$EXEPATH" -C "$INSTDIR"'
  Pop $0
  ${EnableX64FSRedirection}
  ${If} $0 != "0"
    Goto install_failed
  ${EndIf}
  DetailPrint "Program files extracted."
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\${UNINSTALLER}"
  CreateDirectory "$SMPROGRAMS\${PRODUCT}"
  CreateShortcut "$SMPROGRAMS\${PRODUCT}\${PRODUCT}.lnk" "$INSTDIR\${STUDIO_EXE}"
  ${If} ${Errors}
    Goto install_failed
  ${EndIf}
  WriteRegStr HKCU "${ARP}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKCU "${ARP}" "DisplayVersion" "${PRODUCT_VERSION}"
  WriteRegStr HKCU "${ARP}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${ARP}" "DisplayIcon" '"$INSTDIR\${STUDIO_EXE}",0'
  WriteRegStr HKCU "${ARP}" "UninstallString" '"$INSTDIR\${UNINSTALLER}"'
  WriteRegDWORD HKCU "${ARP}" "EstimatedSize" ${PAYLOAD_SIZE_KIB}
  WriteRegDWORD HKCU "${ARP}" "NoModify" 1
  WriteRegDWORD HKCU "${ARP}" "NoRepair" 1
  ${If} ${Errors}
    Goto install_failed
  ${EndIf}
  Goto install_done

  install_failed:
    DeleteRegKey HKCU "${ARP}"
    Delete "$SMPROGRAMS\${PRODUCT}\${PRODUCT}.lnk"
    RMDir "$SMPROGRAMS\${PRODUCT}"
    !insertmacro RemovePayloadFiles
    !insertmacro RemoveEmptyPayloadFolders
    Delete "$INSTDIR\${UNINSTALLER}"
    SetErrorLevel 1
    MessageBox MB_ICONSTOP|MB_OK "Setup could not install the program. Check the folder is writable and has enough free space." /SD IDOK
    Abort
  install_done:
SectionEnd

Section /o "Desktop shortcut" DesktopShortcut
  CreateShortcut "$DESKTOP\${PRODUCT}.lnk" "$INSTDIR\${STUDIO_EXE}"
  WriteRegDWORD HKCU "${ARP}" "DesktopShortcut" 1
SectionEnd

Function un.onInit
  SetShellVarContext current
  ReadRegStr $0 HKCU "${ARP}" "InstallLocation"
  ${If} $0 == ""
  ${OrIf} $0 != $INSTDIR
    MessageBox MB_ICONSTOP|MB_OK "Windows could not match this uninstaller to the installed Callflow Studio."
    Abort
  ${EndIf}
FunctionEnd

Section "Uninstall"
  ClearErrors
  IfFileExists "$INSTDIR\${STUDIO_EXE}" 0 app_removed
  Delete "$INSTDIR\${STUDIO_EXE}"
  ${If} ${Errors}
    MessageBox MB_ICONSTOP|MB_OK "Close the installed copy of Callflow Studio and run the uninstaller again." /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
  app_removed:
  !insertmacro RemovePayloadFiles
  ${If} ${Errors}
    MessageBox MB_ICONSTOP|MB_OK "Some program files could not be removed. Close Callflow Studio and run the uninstaller again."
    SetErrorLevel 1
    Abort
  ${EndIf}
  !insertmacro RemoveEmptyPayloadFolders
  ReadRegDWORD $0 HKCU "${ARP}" "DesktopShortcut"
  ${If} $0 == 1
    Delete "$DESKTOP\${PRODUCT}.lnk"
  ${EndIf}
  Delete "$SMPROGRAMS\${PRODUCT}\${PRODUCT}.lnk"
  RMDir "$SMPROGRAMS\${PRODUCT}"
  DeleteRegKey HKCU "${ARP}"
  Delete "$INSTDIR\${UNINSTALLER}"
  RMDir "$INSTDIR"
SectionEnd
