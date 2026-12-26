; The Windows installer and uninstaller of this fork (KWB-11, and the installer's half of KWB-14 and KWB-15).
; docs/fork/features/windows-installer.md says what it does in plain words.
;
; Copyright 2016-2019 Cargo-Bundle developers <https://github.com/burtonageo/cargo-bundle>
; Copyright 2019-2024 Tauri Programme within The Commons Conservancy
; SPDX-License-Identifier: Apache-2.0
; SPDX-License-Identifier: MIT
; (The licence text is in scripts/licence-texts/tauri-bundler.txt.)
;
; This is Tauri's own installer script, src/bundle/windows/nsis/installer.nsi of the crate tauri-bundler
; 2.10.6, changed in 2026 for this fork. When Tauri is updated, compare that file again. The changes:
; - removed: installing for all users, removing an old WiX installation, the "reinstall or uninstall" page,
;   installing or updating WebView2, file types, link types ("deep links"), the autostart entry, the choice
;   of a language, the start menu subfolder, and shortcuts to an earlier program name;
; - added: the folder rules (folder-rules.nsh), the check for a newer version in every mode, replacing old
;   program files as a whole, removing the background services before the program, exit codes, the drill
;   package, English.nsh.
;
; This is a template. `node apps/desktop/scripts/package-windows.mjs` lets Tauri fill in what stands in
; double braces, and passes installer_hooks: a small file that defines SUPPORT_FOLDER, for a drill also DRILL,
; and reads folder-rules.nsh.
;
; Inputs: the command line, a folder that the user types, the registry of this user, the environment, files
;   in an existing program folder, and the exit code of `kairos-services uninstall`.
; Outputs: the program folder, entries under HKCU, shortcuts, and an exit code.
;   Installer:   0 done, 1 cancelled, 2 stopped (the text says why).
;   Uninstaller: 0 done, 1 cancelled or not finished, 2 stopped, 3 agents are running, 4 the services do not answer.
; Trust boundary: everything in "Inputs". The installer has only the rights of the user, so nobody gains
;   rights through it. What it must not do is delete or run the wrong thing.
; SECURITY:
; - No administrator rights, HKCU only, no service, driver, PATH, file type, link type or autostart entry
;   (NIST CM-7, AC-6). It downloads nothing and changes no protection of Windows.
; - Folders are checked and deleted by folder-rules.nsh only (CWE-22, CWE-59, CWE-732).
; - Programs are started with their full path in quotes and without a shell (CWE-78, CWE-428).
; - An unknown answer stops the work with everything in place (NIST SI-17).
; Dependencies: NSIS 3.13 with its own plug-ins, and nsis_tauri_utils 0.5.3, both pinned by package-windows.mjs.

Unicode true
ManifestDPIAware true
; Sharp text on every display. NSIS' web page does not mention it, but its source does:
; https://github.com/kichik/nsis/blob/5fc0b87b819a9eec006df4967d08e522ddd651c9/Docs/src/attributes.but#L286-L300
ManifestDPIAwareness PerMonitorV2

!if "{{compression}}" == "none"
  SetCompress off
!else
  ; Set the compression algorithm. We default to LZMA.
  SetCompressor /SOLID "{{compression}}"
!endif

; Keep above !include to stay ahead of any plugin command
; see https://github.com/tauri-apps/tauri/pull/15422#discussion_r3289239624
{{#if signed_plugins_path}}
!addplugindir "{{signed_plugins_path}}"
{{/if}}

!include MUI2.nsh
!include FileFunc.nsh
!include x64.nsh
!include WinVer.nsh
!include "utils.nsh"
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"
!include "Win\RestartManager.nsh"

!define MANUFACTURER "{{manufacturer}}"
!define PRODUCTNAME "{{product_name}}"
!define VERSION "{{version}}"
!define VERSIONWITHBUILD "{{version_with_build}}"
!define HOMEPAGE "{{homepage}}"
!define INSTALLMODE "{{install_mode}}"
!define LICENSE "{{license}}"
!define INSTALLERICON "{{installer_icon}}"
!define SIDEBARIMAGE "{{sidebar_image}}"
!define HEADERIMAGE "{{header_image}}"
!define UNINSTALLERICON "{{uninstaller_icon}}"
!define UNINSTALLERHEADERIMAGE "{{uninstaller_header_image}}"
!define MAINBINARYNAME "{{main_binary_name}}"
!define MAINBINARYSRCPATH "{{main_binary_path}}"
!define BUNDLEID "{{bundle_id}}"
!define COPYRIGHT "{{copyright}}"
!define OUTFILE "{{out_file}}"
!define ARCH "{{arch}}"
!define ADDITIONALPLUGINSPATH "{{additional_plugins_path}}"
!define ALLOWDOWNGRADES "{{allow_downgrades}}"
!define INSTALLWEBVIEW2MODE "{{install_webview2_mode}}"
!define WEBVIEW2APPGUID "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCTNAME}"
!define MANUKEY "Software\${MANUFACTURER}"
!define MANUPRODUCTKEY "${MANUKEY}\${PRODUCTNAME}"
!define UNINSTALLERSIGNCOMMAND "{{uninstaller_sign_cmd}}"
!define ESTIMATEDSIZE "{{estimated_size}}"

Var PassiveMode
Var UpdateMode
Var NoShortcutMode
Var EarlierInstall ; The folder of the installation that this one replaces, or "".
Var WelcomeText
Var ServiceSwitches ; What `kairos-services uninstall` gets besides --text.
Var ForceServices
Var DrainServices
Var DeleteData

{{#if installer_hooks}}
!include "{{installer_hooks}}"
{{/if}}

; SECURITY: a configuration that this script was not made for stops the build, so nothing slips in unseen (NIST CM-6).
!ifndef SUPPORT_FOLDER
  !error "SUPPORT_FOLDER is not set. Build with apps/desktop/scripts/package-windows.mjs."
!endif
!if "${INSTALLMODE}" != "currentUser"
  !error "This installer is for one user only (installMode must be currentUser)."
!endif
!if "${INSTALLWEBVIEW2MODE}" != ""
  !error "This installer downloads nothing (webviewInstallMode must be skip)."
!endif
!if "${ALLOWDOWNGRADES}" != "false"
  !error "An older version must not replace a newer one (allowDowngrades must be false)."
!endif
!if "${ARCH}" != "x64"
  !error "The program is built for x64 only."
!endif
!if "${BUNDLEID}" == ""
  !error "The identifier is empty."
!endif
!if "${BUNDLEID}" == "${SUPPORT_FOLDER}"
  !error "The web view's folder and the data folder need different names."
!endif
!if "${LICENSE}" == ""
  !error "The licence is missing (bundle.licenseFile)."
!endif
{{#each file_associations}}
  !error "This installer registers no file types."
{{/each}}
{{#each deep_link_protocols}}
  !error "This installer registers no link types."
{{/each}}
{{#each binaries}}
  !error "Every program comes with the daemon folder, whose manifest lists it."
{{/each}}

Name "${PRODUCTNAME}"
BrandingText "Unofficial fork, not affiliated with the original's author"
OutFile "${OUTFILE}"

; We don't actually use this value as default install path,
; it's just for nsis to append the product name folder in the directory selector
; https://nsis.sourceforge.io/Reference/InstallDir
!define PLACEHOLDER_INSTALL_DIR "placeholder\${PRODUCTNAME}"
InstallDir "${PLACEHOLDER_INSTALL_DIR}"

VIProductVersion "${VERSIONWITHBUILD}"
VIAddVersionKey "ProductName" "${PRODUCTNAME}"
VIAddVersionKey "FileDescription" "${PRODUCTNAME}"
VIAddVersionKey "LegalCopyright" "${COPYRIGHT}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

# additional plugins
!addplugindir "${ADDITIONALPLUGINSPATH}"

; Uninstaller signing command
!if "${UNINSTALLERSIGNCOMMAND}" != ""
  !uninstfinalize '${UNINSTALLERSIGNCOMMAND}'
!endif

; SECURITY: never asks for administrator rights (NIST AC-6).
RequestExecutionLevel user

; A file that cannot be written stops the installation. "Ignore" would leave an incomplete program.
AllowSkipFiles off
; The uninstaller's list shows what `kairos-services uninstall` removes and what it keeps.
ShowUninstDetails show

; Installer icon
!if "${INSTALLERICON}" != ""
  !define MUI_ICON "${INSTALLERICON}"
!endif

; Installer sidebar image
!if "${SIDEBARIMAGE}" != ""
  !define MUI_WELCOMEFINISHPAGE_BITMAP "${SIDEBARIMAGE}"
!endif

; Enable header images for installer and uninstaller pages when either image is configured.
!if "${HEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE
!else if "${UNINSTALLERHEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE
!endif

; Installer header image
!if "${HEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE_BITMAP "${HEADERIMAGE}"
!endif

; Uninstaller header image
!if "${UNINSTALLERHEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE_UNBITMAP "${UNINSTALLERHEADERIMAGE}"
!endif

; Uninstaller icon
!if "${UNINSTALLERICON}" != ""
  !define MUI_UNICON "${UNINSTALLERICON}"
!endif

; Installer pages, must be ordered as they appear
; 1. Welcome Page
!define MUI_WELCOMEPAGE_TITLE "$(welcomeTitle)"
!define MUI_WELCOMEPAGE_TEXT "$WelcomeText"
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
!insertmacro MUI_PAGE_WELCOME

; 2. License Page. "Next" instead of "I Agree": AGPL-3.0 section 9 asks for no acceptance to run the program.
!define MUI_PAGE_HEADER_TEXT "$(licenseTitle)"
!define MUI_PAGE_HEADER_SUBTEXT "$(licenseSubtitle)"
!define MUI_LICENSEPAGE_TEXT_TOP "$(licenseTop)"
!define MUI_LICENSEPAGE_TEXT_BOTTOM "$(licenseBottom)"
!define MUI_LICENSEPAGE_BUTTON "$(^NextBtn)"
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
!insertmacro MUI_PAGE_LICENSE "${LICENSE}"

; 3. Choose install directory page. An update goes where the program is, so it does not ask.
!define MUI_DIRECTORYPAGE_TEXT_TOP "$(folderPageText)"
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipFolderPage
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE LeaveFolderPage
!insertmacro MUI_PAGE_DIRECTORY

; 4. Installation page
!insertmacro MUI_PAGE_INSTFILES

; 5. Finish page
;
; Don't auto jump to finish page after installation page,
; because the installation page has useful info that can be used debug any issues with the installer.
!define MUI_FINISHPAGE_NOAUTOCLOSE
; Use show readme button in the finish page as a button create a desktop shortcut
!ifndef DRILL
  !define MUI_FINISHPAGE_SHOWREADME
  !define MUI_FINISHPAGE_SHOWREADME_TEXT "$(createDesktop)"
  !define MUI_FINISHPAGE_SHOWREADME_FUNCTION CreateDesktopShortcut
!endif
; Show run app after installation.
!ifndef DRILL
  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_FUNCTION RunMainBinary
!endif
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive
!insertmacro MUI_PAGE_FINISH

; Uninstaller Pages
; 1. Confirm uninstall page, with the box that also deletes the data
Var DeleteDataBox
UninstPage custom un.ConfirmPage un.ConfirmLeave

; 2. Uninstalling Page
!insertmacro MUI_UNPAGE_INSTFILES

;Languages
{{#each languages}}
!insertmacro MUI_LANGUAGE "{{this}}"
{{/each}}
{{#each language_files}}
  !include "{{this}}"
{{/each}}

; Used by the installer and the uninstaller.
!macro SHARED_FUNCTIONS un

  ; In: a switch such as "/DRAIN" on the stack. Out: 1 when the command line has exactly this word, else 0.
  ; SECURITY: NSIS' own ${GetOptions} also finds "/P" at the start of "/PURGEDATA". That would skip the page
  ; that asks, and then delete the data (CWE-20).
  Function ${un}HasSwitch
    Exch $0
    Push $1 ; the rest of the command line
    Push $2 ; a character
    Push $3 ; the word so far
    Push $4 ; 1 inside quotes
    StrCpy $1 $CMDLINE
    StrCpy $3 ""
    StrCpy $4 0
    ${Do}
      StrCpy $2 $1 1
      StrCpy $1 $1 "" 1
      ${If} $2 == ""
        StrCpy $4 0 ; The end ends a quotation too.
      ${EndIf}
      ${If} $2 == ""
      ${OrIf} $2 == " "
      ${AndIf} $4 = 0
        ${If} $3 == $0
          StrCpy $0 1
          Goto known
        ${EndIf}
        StrCpy $3 ""
        ${If} $2 == ""
          ${ExitDo}
        ${EndIf}
      ${ElseIf} $2 == '"'
        IntOp $4 1 - $4
        StrCpy $3 "$3$2"
      ${Else}
        StrCpy $3 "$3$2"
      ${EndIf}
    ${Loop}
    StrCpy $0 0
    known:
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; Says the text on the stack: in a window, or on the console that started a silent run.
  Function ${un}Say
    Exch $0
    Push $1
    ${If} ${Silent}
      System::Call 'kernel32::GetStdHandle(i -11) i .r1'
      ${If} $1 = 0
      ${OrIf} $1 = -1
        System::Call 'kernel32::AttachConsole(i -1)'
        System::Call 'kernel32::GetStdHandle(i -11) i .r1'
      ${EndIf}
      ${If} $1 <> 0
      ${AndIf} $1 <> -1
        FileWrite $1 "$0$\r$\n"
      ${EndIf}
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "$0"
    ${EndIf}
    ClearErrors
    Pop $1
    Pop $0
  FunctionEnd

  ; What both do first: the registry and folders of this user, and only one of them at a time.
  Function ${un}Prepare
    !insertmacro SetContext
    ; Two at once would copy and delete in the same folder (CWE-362). 183 means that the name is taken.
    ; Windows frees it when this process ends.
    System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\${BUNDLEID}-setup") p .r0 ?e'
    Pop $0
    ${If} $0 = 183
      Push "$(alreadyOpen)"
      Call ${un}Say
      SetErrorLevel 2
      Quit
    ${EndIf}
    ; SECURITY: a drill package (package-windows.mjs --drill) has the same services inside as the real one. Without
    ; its own data folder and its own names for the services it would replace, and at the end remove, the real ones.
    !ifdef DRILL
      ReadEnvStr $0 KAIROS_SUPPORT
      ReadEnvStr $1 KAIROS_SERVICE_LABEL_PREFIX
      ${If} $0 == ""
      ${OrIf} $1 == ""
        Push "$(drillOnly)"
        Call ${un}Say
        SetErrorLevel 2
        Quit
      ${EndIf}
    !endif
    Push "/P"
    Call ${un}HasSwitch
    Pop $PassiveMode
    Push "/UPDATE"
    Call ${un}HasSwitch
    Pop $UpdateMode
  FunctionEnd

  ; Deletes the folder $R8 in the program folder. First it is renamed, which Windows refuses while a file in
  ; it is in use: then nothing has been changed yet. Out: 1 when it is gone or out of the way, else 0.
  Function ${un}RemoveProgramFolder
    Push $R0
    ${Do}
      ; What an earlier try left. It is no longer used by anything of ours.
      Push "$INSTDIR\$R8.old"
      Call ${un}RemoveTree
      Pop $R0
      ${If} $R0 == ""
        StrCpy $R0 "$INSTDIR\$R8"
        System::Call 'kernel32::GetFileAttributesW(w R0) i .R0'
        ${If} $R0 = -1
          StrCpy $R0 1
          ${ExitDo}
        ${EndIf}
        ClearErrors
        Rename "$INSTDIR\$R8" "$INSTDIR\$R8.old"
        ${IfNot} ${Errors}
          Push "$INSTDIR\$R8.old"
          Call ${un}RemoveTree
          Pop $R0
          ${If} $R0 != ""
            DetailPrint "$(oldFilesLeft) $R0"
          ${EndIf}
          StrCpy $R0 1
          ${ExitDo}
        ${EndIf}
      ${EndIf}
      StrCpy $R0 0
      ${If} $PassiveMode = 1
        ${ExitDo}
      ${EndIf}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(filesInUse)" /SD IDCANCEL IDRETRY again
      ${ExitDo}
      again:
    ${Loop}
    ClearErrors
    Exch $R0
  FunctionEnd
!macroend
!insertmacro SHARED_FUNCTIONS ""
!insertmacro SHARED_FUNCTIONS "un."

Function .onInit
  Call Prepare
  Push "/NS"
  Call HasSwitch
  Pop $NoShortcutMode
  !ifdef DRILL
    StrCpy $NoShortcutMode 1 ; A shortcut starts the program without the two variables of the drill.
  !endif

  ; Build 17763 is the first Windows whose consoles the terminal host can open. Only Windows 11 is tested.
  ${IfNot} ${RunningX64}
  ${OrIfNot} ${AtLeastBuild} 17763
    Push "$(needs64Bit)"
    Goto refuse
  ${EndIf}

  ; WebView2 writes its version here, for all users or for this one. "0.0.0.0" is what an uninstalled one leaves.
  ReadRegStr $0 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    ReadRegStr $0 HKCU "SOFTWARE\Microsoft\EdgeUpdate\Clients\${WEBVIEW2APPGUID}" "pv"
  ${EndIf}
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    Push "$(needsWebView2)"
    Goto refuse
  ${EndIf}

  Call FindEarlierInstall
  ${If} $EarlierInstall == ""
    StrCpy $WelcomeText "$(welcomeText)"
  ${Else}
    StrCpy $WelcomeText "$(updateText)"
    ; Refuse an older version over a newer one, in every mode.
    ReadRegStr $R0 HKCU "${UNINSTKEY}" "DisplayVersion"
    ${If} $R0 != ""
      nsis_tauri_utils::SemverCompare "${VERSION}" $R0
      Pop $R1
      ${If} $R1 = -1
        Push "$(newerInstalled)"
        Goto refuse
      ${EndIf}
    ${EndIf}
  ${EndIf}

  ; SECURITY: when NSIS cannot use the folder of "/D=" (a drive, a file, a network folder), it forgets it and
  ; takes the default one without a word, and also when quotes stand around the whole "/D=...". Take it back
  ; from the command line, so that it is checked like any other: used, or refused with a reason (CWE-20).
  ${If} $INSTDIR == "${PLACEHOLDER_INSTALL_DIR}"
    System::Call 'kernel32::GetCommandLineW() w .r0'
    ${Do}
      StrCpy $1 $0 4
      ${If} $1 == " /D="
      ${OrIf} $1 == '"/D='
        StrCpy $INSTDIR $0 "" 4
        ${ExitDo}
      ${EndIf}
      StrCpy $0 $0 "" 1
    ${LoopUntil} $0 == ""
  ${EndIf}

  ; No folder was given.
  ${If} $INSTDIR == "${PLACEHOLDER_INSTALL_DIR}"
    ${If} $EarlierInstall == ""
      StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCTNAME}"
    ${Else}
      StrCpy $INSTDIR $EarlierInstall
    ${EndIf}
  ${EndIf}
  Return

  refuse:
  Call Say
  SetErrorLevel 2
  Quit
FunctionEnd

Section Install
  ; SECURITY: checked here for every mode. A silent installation shows no folder page, and since that page the
  ; folder can have changed (CWE-367).
  Call CheckInstallFolder
  Pop $0
  ${If} $0 != ""
    Push $0
    Call Say
    Abort "$0"
  ${EndIf}

  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

  Call CreatePrivateFolder
  Pop $0
  ${If} $0 != ""
    RMDir "$INSTDIR" ; Only when it is empty, so only when it was just created.
    Push $0
    Call Say
    Abort "$0"
  ${EndIf}

  ; The program files of an earlier version go as a whole, so that no old file stays between new ones. They are
  ; ours when a manifest lies there, or when an earlier run says that it was copying.
  ReadRegStr $1 HKCU "${MANUPRODUCTKEY}" "State"
  ${If} ${FileExists} "$INSTDIR\daemon\manifest.json"
  ${OrIf} $1 == "copying"
    StrCpy $R8 "daemon"
    Call RemoveProgramFolder
    Pop $0
    ${If} $0 = 1
      StrCpy $R8 "licenses"
      Call RemoveProgramFolder
      Pop $0
    ${EndIf}
    ${If} $0 <> 1
      ${If} ${Silent}
        Push "$(filesInUse)"
        Call Say
      ${EndIf}
      Abort "$(filesInUse)"
    ${EndIf}
  ${EndIf}

  ; From here on the folder is known as ours, also when the installation is interrupted.
  WriteRegStr HKCU "${MANUPRODUCTKEY}" "" $INSTDIR
  WriteRegStr HKCU "${MANUPRODUCTKEY}" "State" "copying"

  SetOutPath $INSTDIR

  ; Copy main executable
  File "${MAINBINARYSRCPATH}"

  ; Copy resources
  {{#each resources_dirs}}
    CreateDirectory "$INSTDIR\\{{this}}"
  {{/each}}
  {{#each resources}}
    File /a "/oname={{this.[1]}}" "{{no-escape @key}}"
  {{/each}}

  ; Create uninstaller
  WriteUninstaller "$INSTDIR\uninstall.exe"

  ${IfNot} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
  ${OrIfNot} ${FileExists} "$INSTDIR\uninstall.exe"
  ${OrIfNot} ${FileExists} "$INSTDIR\daemon\manifest.json"
  ${OrIfNot} ${FileExists} "$INSTDIR\licenses\LICENSE.txt"
    Push "$(filesMissing)"
    Call Say
    Abort "$(filesMissing)"
  ${EndIf}

  ; Registry information for add/remove programs
  WriteRegStr HKCU "${UNINSTKEY}" "MainBinaryName" "${MAINBINARYNAME}.exe"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayName" "${PRODUCTNAME}"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayIcon" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\""
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTKEY}" "Publisher" "${MANUFACTURER}"
  WriteRegStr HKCU "${UNINSTKEY}" "InstallLocation" "$\"$INSTDIR$\""
  WriteRegStr HKCU "${UNINSTKEY}" "UninstallString" "$\"$INSTDIR\uninstall.exe$\""
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoModify" "1"
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoRepair" "1"
  WriteRegDWORD HKCU "${UNINSTKEY}" "EstimatedSize" "${ESTIMATEDSIZE}"

  !if "${HOMEPAGE}" != ""
    WriteRegStr HKCU "${UNINSTKEY}" "URLInfoAbout" "${HOMEPAGE}"
    WriteRegStr HKCU "${UNINSTKEY}" "URLUpdateInfo" "${HOMEPAGE}"
    WriteRegStr HKCU "${UNINSTKEY}" "HelpLink" "${HOMEPAGE}"
  !endif
  DeleteRegValue HKCU "${MANUPRODUCTKEY}" "State"

  Call CreateStartMenuShortcut

  ; Create desktop shortcut for silent and passive installers
  ; because finish page will be skipped
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
    Call CreateDesktopShortcut
  ${EndIf}

  ; Auto close this page for passive mode
  ${If} $PassiveMode = 1
    SetAutoClose true
  ${EndIf}
SectionEnd

Function .onInstSuccess
!ifndef DRILL
  ; Check for `/R` flag only in silent and passive installers because
  ; GUI installer has a toggle for the user to (re)start the app
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
    Push "/R"
    Call HasSwitch
    Pop $R0
    ${If} $R0 = 1
      Call RunMainBinary
    ${EndIf}
  ${EndIf}
!endif
FunctionEnd

Function un.onInit
  Call un.Prepare
  Push "/DRAIN"
  Call un.HasSwitch
  Pop $DrainServices
  Push "/FORCE"
  Call un.HasSwitch
  Pop $ForceServices
  Push "/PURGEDATA"
  Call un.HasSwitch
  Pop $DeleteData
FunctionEnd

Section Uninstall
  ; A program's current folder cannot be deleted, and nothing is looked up there. So not the program folder.
  SetOutPath "$WINDIR"

  ; SECURITY: this file can be copied or started with any folder (_?=). Only the folder that the registry
  ; names, with our own files in it, is touched (CWE-22, CWE-73).
  Push $INSTDIR
  Call un.ResolveFolder
  Pop $R1
  ReadRegStr $R2 HKCU "${MANUPRODUCTKEY}" ""
  Push $R2
  Call un.ResolveFolder
  Pop $R2
  Push $R1
  Push $R2
  Call un.SameOrInside
  Pop $R3
  StrLen $R4 $R1
  StrLen $R5 $R2
  ${If} $R1 == ""
  ${OrIf} $R3 <> 1
  ${OrIf} $R4 <> $R5
  ${OrIf} $R4 <= 3
    Push "$(notOurFolder)"
    Call un.Say
    Abort "$(notOurFolder)"
  ${EndIf}
  StrCpy $INSTDIR $R1

  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

  ; The background services first, while the program that removes them is still there. Not on an update: they
  ; go on, with their tokens and their data.
  ${If} $UpdateMode <> 1
    Call un.RemoveServices
  ${EndIf}

  ; The program. The daemon folder goes last: until then the uninstaller can be started again and finds what
  ; removes the services. A folder is renamed first, so a file in use stops this before it is half deleted.
  Push "$INSTDIR\${MAINBINARYNAME}.exe"
  Call un.RemoveTree
  Pop $R9
  ${If} $R9 == ""
    StrCpy $R8 "licenses"
    Call un.RemoveProgramFolder
    Pop $0
    ${If} $0 = 1
      StrCpy $R8 "daemon"
      Call un.RemoveProgramFolder
      Pop $0
    ${EndIf}
    ${If} $0 <> 1
      StrCpy $R9 "$INSTDIR\$R8"
    ${EndIf}
  ${EndIf}
  ${If} $R9 != ""
    ; The uninstaller and its entry stay, so that it can be started again.
    Push "$(programLeft)$\r$\n$R9"
    Call un.Say
    SetErrorLevel 1
    Abort "$(programLeft) $R9"
  ${EndIf}

  ; Delete uninstaller
  Delete "$INSTDIR\uninstall.exe"
  ; Only when it is empty. What somebody else put there stays.
  RMDir "$INSTDIR"
  ${If} ${FileExists} "$INSTDIR\*.*"
    Push "$(filesLeft)$\r$\n$INSTDIR"
    Call un.Say
  ${EndIf}

  ; Remove shortcuts if not updating
  ${If} $UpdateMode <> 1
    !insertmacro DeleteAppUserModelId

    ; Remove start menu shortcut
    !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${EndIf}

    ; Remove desktop shortcuts
    !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 = 1
      !insertmacro UnpinShortcut "$DESKTOP\${PRODUCTNAME}.lnk"
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}

    ; Remove registry information for add/remove programs
    DeleteRegKey HKCU "${UNINSTKEY}"
    DeleteRegKey HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"

    ; WebView2's folder: the page's cache and settings. Its processes end a moment after the window, so try for a while.
    StrCpy $R9 "$LOCALAPPDATA\${BUNDLEID}"
    ${For} $R7 1 20
      Push $R9
      Call un.RemoveTree
      Pop $R8
      ${If} $R8 == ""
        ${ExitFor}
      ${EndIf}
      Sleep 500
    ${Next}
    ${If} $R8 != ""
      Push "$(filesLeft)$\r$\n$R9"
      Call un.Say
    ${EndIf}
  ${EndIf}

  ; Auto close if passive mode or updating
  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    SetAutoClose true
  ${EndIf}
SectionEnd

; Runs `kairos-services uninstall` and asks about running agents. It returns only when the command ended with
; 0. Otherwise the uninstaller ends here, with every program file in place.
; The command's exit codes: 0 done, 2 wrong usage or a data folder that is not allowed, 3 agents are running, 4 the
; services do not answer or agents did not end within the time of --drain, 1 anything else. With 3 it changed
; nothing. With 4 the services are still installed; after --drain some agents may have ended.
Function un.RemoveServices
  ${IfNot} ${FileExists} "$INSTDIR\daemon\node\bin\node.exe"
  ${OrIfNot} ${FileExists} "$INSTDIR\daemon\bin\kairos-services.js"
    Push "$(servicesMissing)"
    Call un.Say
    SetErrorLevel 1
    Abort "$(servicesMissing)"
  ${EndIf}

  ; SECURITY: these two can make Node load other code than ours (CWE-427, CWE-15).
  System::Call 'kernel32::SetEnvironmentVariableW(w "NODE_OPTIONS", p 0)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "NODE_PATH", p 0)'

  ${Do}
    ; /FORCE includes what /DRAIN does.
    StrCpy $ServiceSwitches ""
    ${If} $ForceServices = 1
      StrCpy $ServiceSwitches " --force"
    ${ElseIf} $DrainServices = 1
      StrCpy $ServiceSwitches " --drain"
    ${EndIf}
    ${If} $DeleteData = 1
      StrCpy $ServiceSwitches "$ServiceSwitches --purge-data"
    ${EndIf}

    DetailPrint "$(servicesFirst)"
    ; SECURITY: full paths in quotes, only fixed words after them, and no shell (CWE-78, CWE-428). It is ended
    ; when it says nothing for 15 minutes; its own waits are far shorter.
    nsExec::ExecToLog /TIMEOUT=900000 '"$INSTDIR\daemon\node\bin\node.exe" "$INSTDIR\daemon\bin\kairos-services.js" uninstall --text$ServiceSwitches'
    Pop $0
    ${If} $0 == "0"
      Return
    ${EndIf}

    ${If} $0 == "3"
    ${AndIf} $DrainServices <> 1
    ${AndIf} $ForceServices <> 1
      ${If} ${Silent}
      ${OrIf} $PassiveMode = 1
        Push "$(stoppedAgents)"
        Call un.Say
        SetErrorLevel 3
        Abort "$(stoppedAgents)"
      ${EndIf}
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "$(askDrain)" IDYES drain
      SetErrorLevel 3
      Abort "$(stoppedAgents)"
      drain:
      StrCpy $DrainServices 1
    ${ElseIf} $0 == "4"
    ${AndIf} $ForceServices <> 1
      ${If} ${Silent}
      ${OrIf} $PassiveMode = 1
        Push "$(stoppedNoAnswer)"
        Call un.Say
        SetErrorLevel 4
        Abort "$(stoppedNoAnswer)"
      ${EndIf}
      MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "$(askForce)" IDYES force
      SetErrorLevel 4
      Abort "$(stoppedNoAnswer)"
      force:
      StrCpy $ForceServices 1
    ${Else}
      ; Everything else, also "error" (it could not be started) and "timeout".
      Push "$(servicesFailed)"
      Call un.Say
      SetErrorLevel 1
      Abort "$(servicesFailed) ($0)"
    ${EndIf}
  ${Loop}
FunctionEnd

Function un.ConfirmPage
  ${If} $PassiveMode = 1
    Abort
  ${EndIf}
  !insertmacro MUI_HEADER_TEXT "$(confirmTitle)" "$(confirmSubtitle)"
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    ; SECURITY: without this page nobody was asked, so stop (NIST SI-17).
    SetErrorLevel 2
    Quit
  ${EndIf}
  ${NSD_CreateLabel} 0 0 100% 26u "$(confirmText)"
  Pop $0
  ${NSD_CreateLabel} 0 32u 100% 18u "$INSTDIR"
  Pop $0
  ${NSD_CreateCheckBox} 0 58u 100% 12u "$(deleteAppData)"
  Pop $DeleteDataBox
  ${NSD_CreateLabel} 12u 72u -12u 56u "$(deleteAppDataNote)"
  Pop $0
  ${If} $DeleteData = 1
    ${NSD_Check} $DeleteDataBox
  ${EndIf}
  GetDlgItem $0 $HWNDPARENT 1
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$(^UninstallBtn)"
  nsDialogs::Show
FunctionEnd

Function un.ConfirmLeave
  ${NSD_GetState} $DeleteDataBox $DeleteData
FunctionEnd

Function SkipIfPassive
  ${IfThen} $PassiveMode = 1  ${|} Abort ${|}
FunctionEnd

Function SkipFolderPage
  ${If} $PassiveMode = 1
  ${OrIf} $EarlierInstall != ""
    Abort
  ${EndIf}
FunctionEnd

; Stays on the page while the folder is refused.
Function LeaveFolderPage
  Call CheckInstallFolder
  Pop $0
  ${If} $0 != ""
    Push $0
    Call Say
    Abort
  ${EndIf}
FunctionEnd

!ifndef DRILL
Function RunMainBinary
  nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
FunctionEnd
!endif

; With /UPDATE the shortcuts stay as the user has them.
Function CreateStartMenuShortcut
  ${If} $UpdateMode = 1
  ${OrIf} $NoShortcutMode = 1
    Return
  ${EndIf}
  CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
  !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
FunctionEnd

Function CreateDesktopShortcut
  ${If} $UpdateMode = 1
  ${OrIf} $NoShortcutMode = 1
    Return
  ${EndIf}
  CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
  !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
FunctionEnd
