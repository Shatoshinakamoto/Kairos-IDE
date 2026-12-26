; Which folder the program may be installed into, and how a folder is deleted (KWB-11).
; Read by installer.nsi. docs/fork/features/windows-installer.md explains the rules in plain words.
;
; Inputs: a folder that a person typed or passed with /D=, the environment variable KAIROS_SUPPORT, the
;   registry entry of an earlier installation, and whatever lies in those folders.
; Outputs: the folder's full, real path, or the reason why it is refused. Deleted files.
; Trust boundary: all of these inputs can come from another program or a careless hand. The installer runs
;   with the rights of the user and never with more, so the danger is not a gain of rights. The danger is
;   that a wrong path deletes the user's own files.
; SECURITY:
; - Paths are compared only after Windows itself resolved links, short names (PROGRA~1) and "subst" drives,
;   letter by letter and without regard to upper and lower case, the way NTFS compares names (CWE-22, CWE-59, CWE-178).
; - A folder is deleted by walking it with the exact names that Windows lists. A link (junction, symbolic
;   link, mounted drive) inside it is removed as a link and is never followed (CWE-59). NSIS' own
;   "RMDir /r" is not used anywhere, because it does not promise that.
; - The installer and the uninstaller both check that the user's data does not lie in a folder that they delete.
; - Outside the user's own profile, where Windows often lets every account write, the folder gets rights for
;   this user, Windows and administrators only, and belongs to this user (CWE-732, CWE-282, NIST AC-6). A drive
;   that cannot do that is refused.
; - Everything that cannot be found out is an error, never a pass (NIST SI-17).
; Dependencies: NSIS 3 with LogicLib and FileFunc, and its System plug-in for calls into Windows.

; The longest folder for the program. The longest path in the package has 140 characters
; (scripts/windows-payload.mjs), and Windows allows 259 in all.
!define LONGEST_FOLDER 100

; Refuses $R1 (a resolved folder) when it is the folder `path`, inside it or around it. Jumps to `refused`
; with the reason in $R0. The program's files and the user's data must never share a folder: an update and the
; uninstaller delete the first, and deleting the data must not delete the program.
!macro KEEP_APART un path
  Push "${path}"
  Call ${un}ResolveFolder
  Pop $R2
  ${If} $R2 == ""
    ; SECURITY: a data folder that cannot be checked cannot be kept apart either.
    StrCpy $R0 "$(folderDataUnknown)"
    Goto refused
  ${EndIf}
  Push $R1
  Push $R2
  Call ${un}SameOrInside
  Pop $R3
  Push $R2
  Push $R1
  Call ${un}SameOrInside
  Pop $R4
  ${If} $R3 = 1
  ${OrIf} $R4 = 1
    StrCpy $R0 "$(folderTouchesData)"
    Goto refused
  ${EndIf}
!macroend

; Once for the installer and once for the uninstaller (`un` is "" or "un."): NSIS keeps their functions apart.
!macro FOLDER_RULES un

  ; In: a path on the stack. Out: its full, real path on a drive of this PC, or "" when it is not one or
  ; cannot be checked. The folder need not exist: the part that exists is resolved, the rest is added.
  ; Only a drive's root keeps its last "\".
  Function ${un}ResolveFolder
    Exch $0
    Push $1 ; a handle, a length or an error number
    Push $2 ; the part that is looked at
    Push $3 ; the rest, which does not exist yet
    Push $4 ; the real path of the part

    ; SECURITY: "X:\..." or "X:/..." only. No network path, no "\\?\" or "\\.\" form, no path relative to a folder.
    StrCpy $1 $0 1
    StrCpy $2 $0 1 1
    StrCpy $3 $0 1 2
    StrCpy $4 $0
    StrCpy $0 "" ; The answer, until everything below has gone well.
    ${If} $1 == ""
    ${OrIf} $2 != ":"
      Goto resolved
    ${EndIf}
    ${If} $3 != "\"
    ${AndIf} $3 != "/"
      Goto resolved
    ${EndIf}

    ; Characters that no Windows name has. A ":" further on would name a hidden stream of a file.
    StrCpy $2 2
    ${Do}
      StrCpy $1 $4 1 $2
      ${If} $1 == ":"
      ${OrIf} $1 == '"'
      ${OrIf} $1 == "<"
      ${OrIf} $1 == ">"
      ${OrIf} $1 == "|"
      ${OrIf} $1 == "?"
      ${OrIf} $1 == "*"
        Goto resolved
      ${EndIf}
      IntOp $2 $2 + 1
    ${LoopUntil} $1 == ""

    ; Without "." and "..", with "\" only.
    System::Call 'kernel32::GetFullPathNameW(w r4, i ${NSIS_MAX_STRLEN}, w .r2, p 0) i .r1'
    StrCpy $4 ""
    ${If} $1 = 0
    ${OrIf} $1 >= ${NSIS_MAX_STRLEN}
      Goto resolved
    ${EndIf}

    StrCpy $3 ""
    ${Do}
      ; No access is asked for, only the name. 0x02000000 opens a folder, 3 only something that exists.
      System::Call 'kernel32::CreateFileW(w r2, i 0, i 7, p 0, i 3, i 0x02000000, p 0) i .r1 ?e'
      Pop $0
      ${If} $1 <> -1
        System::Call 'kernel32::GetFinalPathNameByHandleW(p r1, w .r4, i ${NSIS_MAX_STRLEN}, i 0) i .r0'
        System::Call 'kernel32::CloseHandle(p r1)'
        ${If} $0 = 0
        ${OrIf} $0 >= ${NSIS_MAX_STRLEN}
          StrCpy $4 ""
        ${EndIf}
        ${ExitDo}
      ${EndIf}
      ; Go up only when it is "not found" (2 and 3). Any other answer means that it cannot be checked.
      ${If} $0 <> 2
      ${AndIf} $0 <> 3
        ${ExitDo}
      ${EndIf}
      StrLen $0 $2
      ${If} $0 <= 3
        ${ExitDo} ; Not even the drive is there.
      ${EndIf}
      ${GetParent} $2 $1
      StrLen $0 $1
      StrCpy $3 "$2$3"
      StrCpy $3 $3 "" $0
      StrCpy $2 $1
      ${If} $0 = 2
        StrCpy $2 "$1\"
      ${EndIf}
    ${Loop}

    StrCpy $0 ""
    StrCpy $1 $4 4
    StrCpy $2 $4 2 5
    ${If} $1 == "\\?\"
    ${AndIf} $2 == ":\"
      ; SECURITY: a network folder answers "\\?\UNC\...", so it does not get here, also not behind a drive letter.
      StrCpy $4 $4 "" 4
      StrCpy $1 $4 1 -1
      ${If} $1 == "\"
      ${AndIf} $3 != ""
        StrCpy $4 $4 -1
      ${EndIf}
      StrCpy $0 "$4$3"
    ${EndIf}

    resolved:
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; In: a folder on the stack, then above it the folder around it. Both from ResolveFolder.
  ; Out: 1 when the first is the second or inside it, else 0.
  Function ${un}SameOrInside
    Exch $0 ; the outer folder
    Exch
    Exch $1 ; the inner one
    Push $2
    Push $3
    ; With a "\" at the end, so that C:\Data2 is not inside C:\Data.
    StrCpy $2 $0 1 -1
    ${If} $2 != "\"
      StrCpy $0 "$0\"
    ${EndIf}
    StrCpy $2 $1 1 -1
    ${If} $2 != "\"
      StrCpy $1 "$1\"
    ${EndIf}
    StrLen $2 $0
    StrLen $3 $1
    ${If} $3 >= $2
      ; Letters are compared as Windows' file system does, not by the rules of a language. 2 means equal.
      System::Call 'kernel32::CompareStringOrdinal(w r1, i r2, w r0, i r2, i 1) i .r3'
      ${If} $3 = 2
        StrCpy $0 1
      ${Else}
        StrCpy $0 0
      ${EndIf}
    ${Else}
      StrCpy $0 0
    ${EndIf}
    Pop $3
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; In: a file or folder on the stack. Deletes it with everything in it.
  ; Out: "", or the first path that could not be deleted. Nothing there is not an error.
  ; SECURITY: a link is deleted as a link. Its target is neither listed nor touched (CWE-59).
  Function ${un}RemoveTree
    Exch $0
    Push $1 ; the search
    Push $2 ; a name in the folder
    Push $3 ; attributes, or an answer
    Push $4 ; the first path that stayed
    Push $5 ; the path in the form that is used exactly as it stands
    StrCpy $4 ""
    StrCpy $5 "\\?\$0"

    System::Call 'kernel32::GetFileAttributesW(w r5) i .r3 ?e'
    Pop $2
    ${If} $3 = -1
      ${If} $2 <> 2
      ${AndIf} $2 <> 3
        StrCpy $4 $0
      ${EndIf}
      Goto removed
    ${EndIf}

    IntOp $2 $3 & 0x400 ; a link (reparse point)
    ${If} $2 = 0
      IntOp $1 $3 & 1 ; read-only
      ${If} $1 <> 0
        System::Call 'kernel32::SetFileAttributesW(w r5, i 0x80)'
      ${EndIf}
    ${EndIf}
    IntOp $3 $3 & 0x10 ; a folder, or a link to one

    ${If} $3 = 0
      System::Call 'kernel32::DeleteFileW(w r5) i .r3'
      ${If} $3 = 0
        StrCpy $4 $0
      ${EndIf}
      Goto removed
    ${EndIf}

    ${If} $2 = 0
      ; A name that is too long for NSIS would be cut and could name something else. So stop well before that.
      StrLen $3 $0
      ${If} $3 > 700
        StrCpy $4 $0
        Goto removed
      ${EndIf}
      ClearErrors
      FindFirst $1 $2 "$5\*"
      ${DoUntil} ${Errors}
        ${If} $2 != "."
        ${AndIf} $2 != ".."
          Push "$0\$2"
          Call ${un}RemoveTree
          Pop $3
          ${If} $4 == ""
            StrCpy $4 $3
          ${EndIf}
        ${EndIf}
        ClearErrors
        FindNext $1 $2
      ${Loop}
      FindClose $1
    ${EndIf}

    ; Deletes only an empty folder, or the link itself.
    System::Call 'kernel32::RemoveDirectoryW(w r5) i .r3'
    ${If} $3 = 0
    ${AndIf} $4 == ""
      StrCpy $4 $0
    ${EndIf}

    removed:
    StrCpy $0 $4
    ClearErrors
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Exch $0
  FunctionEnd

  ; In: $R1, a folder from ResolveFolder that an update or the uninstaller deletes in. Out: "", or why the
  ; user's data is not safe from that. Changes $R0 and $R2 to $R4.
  ; The data is in the usual folder, or in the one that KAIROS_SUPPORT names instead. The services take
  ; %LOCALAPPDATA% from the environment, which can differ from what Windows says.
  Function ${un}CheckDataIsApart
    StrCpy $R0 ""
    !insertmacro KEEP_APART "${un}" "$LOCALAPPDATA\${SUPPORT_FOLDER}"
    ReadEnvStr $R2 LOCALAPPDATA
    ${If} $R2 != ""
      !insertmacro KEEP_APART "${un}" "$R2\${SUPPORT_FOLDER}"
    ${EndIf}
    ReadEnvStr $R2 KAIROS_SUPPORT
    ${If} $R2 != ""
      !insertmacro KEEP_APART "${un}" "$R2"
    ${EndIf}
    refused:
    Push $R0
  FunctionEnd
!macroend

!insertmacro FOLDER_RULES ""
!insertmacro FOLDER_RULES "un."

; In: a folder on the stack. Out: 1 when nothing is in it or it does not exist, else 0.
Function FolderIsEmpty
  Exch $0
  Push $1
  Push $2
  StrCpy $2 "\\?\$0"
  System::Call 'kernel32::GetFileAttributesW(w r2) i .r1'
  ${If} $1 = -1
    StrCpy $0 1
  ${Else}
    IntOp $1 $1 & 0x10
    ${If} $1 = 0
      StrCpy $0 0 ; A file.
    ${Else}
      ClearErrors
      FindFirst $1 $2 "\\?\$0\*"
      ${If} ${Errors}
        StrCpy $0 0 ; It cannot be listed.
      ${Else}
        StrCpy $0 1
        ${DoUntil} ${Errors}
          ${If} $2 != "."
          ${AndIf} $2 != ".."
            StrCpy $0 0
          ${EndIf}
          FindNext $1 $2
        ${Loop}
        FindClose $1
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ClearErrors
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

; Checks $INSTDIR. Out: "" and $INSTDIR as a full, real path, or the reason for the refusal.
; $EarlierInstall must be set (FindEarlierInstall). Changes $R0 to $R4.
Function CheckInstallFolder
  Push $INSTDIR
  Call ResolveFolder
  Pop $R1
  StrCpy $R0 ""
  ${If} $R1 == ""
    StrCpy $R0 "$(folderNotLocal)"
    Goto refused
  ${EndIf}

  StrLen $R2 $R1
  ${If} $R2 <= 3
    StrCpy $R0 "$(folderIsDrive)"
    Goto refused
  ${EndIf}
  ${If} $R2 > ${LONGEST_FOLDER}
    StrCpy $R0 "$(folderTooLong)"
    Goto refused
  ${EndIf}

  ; 2 is a removable drive, 3 a fixed one. The rest: unknown, missing, network, CD, memory.
  StrCpy $R2 $R1 3
  System::Call 'kernel32::GetDriveTypeW(w R2) i .R3'
  ${If} $R3 <> 2
  ${AndIf} $R3 <> 3
    StrCpy $R0 "$(folderNotLocal)"
    Goto refused
  ${EndIf}

  Call CheckDataIsApart
  Pop $R0
  ${If} $R0 != ""
    Goto refused
  ${EndIf}
  ; The web view's folder, which the uninstaller deletes as a whole.
  !insertmacro KEEP_APART "" "$LOCALAPPDATA\${BUNDLEID}"

  ${If} $EarlierInstall != ""
    ; An update goes where the program already is. A second copy would leave the first one behind without an uninstaller.
    Push $R1
    Push $EarlierInstall
    Call SameOrInside
    Pop $R3
    StrLen $R2 $R1
    StrLen $R4 $EarlierInstall
    ${If} $R3 <> 1
    ${OrIf} $R2 <> $R4
      StrCpy $R0 "$(folderOtherInstall)"
      Goto refused
    ${EndIf}
  ${Else}
    ; SECURITY: never into a folder that holds something else, because an update and the uninstaller delete there.
    Push $R1
    Call FolderIsEmpty
    Pop $R3
    ${If} $R3 <> 1
      StrCpy $R0 "$(folderNotEmpty)"
      Goto refused
    ${EndIf}
  ${EndIf}

  StrCpy $INSTDIR $R1
  refused:
  Push $R0
FunctionEnd

; Sets $EarlierInstall to the folder of an earlier installation of this program, or "". Changes $R0 and $R1.
; It counts only when the registry names the folder and the folder holds something of the program, or the
; registry says that copying began there. So a folder of the user's is never taken for ours.
Function FindEarlierInstall
  StrCpy $EarlierInstall ""
  ReadRegStr $R0 HKCU "${MANUPRODUCTKEY}" ""
  ${If} $R0 == ""
    Return
  ${EndIf}
  Push $R0
  Call ResolveFolder
  Pop $R0
  ${If} $R0 == ""
    Return
  ${EndIf}
  StrLen $R1 $R0
  ${If} $R1 <= 3
    Return
  ${EndIf}
  ReadRegStr $R1 HKCU "${MANUPRODUCTKEY}" "State"
  ${If} ${FileExists} "$R0\uninstall.exe"
  ${OrIf} ${FileExists} "$R0\${MAINBINARYNAME}.exe"
  ${OrIf} ${FileExists} "$R0\daemon\manifest.json"
    StrCpy $EarlierInstall $R0
  ${ElseIf} $R1 == "copying"
  ${AndIf} ${FileExists} "$R0\*.*"
    StrCpy $EarlierInstall $R0
  ${EndIf}
FunctionEnd

; Creates $INSTDIR. Outside the user's profile only this user, Windows and administrators get access to it.
; Out: "", or the reason why that failed. $EarlierInstall must be set. Changes $R0 to $R7.
; SECURITY: a new folder in the root of a second drive is often writable for every account of the PC. Another
; account could then change a program that this user starts (CWE-732, CWE-427). The rights of the folders
; around it stay as they are: who may rename those can still put another folder in its place.
Function CreatePrivateFolder
  ClearErrors
  CreateDirectory "$INSTDIR"
  ${If} ${Errors}
    Push "$(folderNotCreated)"
    Return
  ${EndIf}
  Push "$PROFILE"
  Call ResolveFolder
  Pop $R1
  ${If} $R1 != ""
    Push $INSTDIR
    Push $R1
    Call SameOrInside
    Pop $R2
    ${If} $R2 = 1
      Push "" ; Windows already protects the profile.
      Return
    ${EndIf}
  ${EndIf}

  StrCpy $R0 "$(folderNotPrivate)"
  StrCpy $R5 ""
  ; A drive without access rights (FAT32, exFAT) can answer "done" and do nothing. Flag 8 says that it keeps them.
  StrCpy $R7 $INSTDIR
  System::Call 'kernel32::GetVolumePathNameW(w R7, w .R6, i ${NSIS_MAX_STRLEN}) i .R2'
  System::Call 'kernel32::GetVolumeInformationW(w R6, p 0, i 0, p 0, p 0, *i .R3, p 0, i 0) i .R2'
  IntOp $R3 $R3 & 8
  ${If} $R2 = 0
  ${OrIf} $R3 = 0
    Push $R0
    Return
  ${EndIf}
  ; The user of this process: the token (8 asks to read it), then the user in it (1), then the user as text.
  System::Call 'advapi32::OpenProcessToken(p -1, i 8, *p .R1) i .R2'
  ${If} $R2 <> 0
    System::Alloc 1024
    Pop $R3
    System::Call 'advapi32::GetTokenInformation(p R1, i 1, p R3, i 1024, *i .R4) i .R2'
    ${If} $R2 <> 0
      System::Call '*$R3(p .R4)'
      System::Call 'advapi32::ConvertSidToStringSidW(p R4, *p .R6) i .R2'
      ${If} $R2 <> 0
        System::Call 'kernel32::lstrcpynW(w .R5, p R6, i 200) p' ; Up to its end, never past the buffer.
        System::Call 'kernel32::LocalFree(p R6)'
      ${EndIf}
    ${EndIf}
    System::Free $R3
    System::Call 'kernel32::CloseHandle(p R1)'
  ${EndIf}
  ${If} $R5 != ""
    ; Full access for Windows (SY), administrators (BA) and the user, for the folder and what comes into it. "P"
    ; stops the rights of the folder above. "O" makes the user the owner: somebody else can have made the empty
    ; folder that was chosen, and an owner may always change the rights again (CWE-282).
    StrCpy $R5 "O:$R5D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;$R5)"
    System::Call 'advapi32::ConvertStringSecurityDescriptorToSecurityDescriptorW(w R5, i 1, *p .R6, p 0) i .R2'
    ${If} $R2 <> 0
      StrCpy $R7 $INSTDIR
      ; 4 sets the list of who may do what, 1 the owner. In this order, because the first allows the second.
      System::Call 'advapi32::SetFileSecurityW(w R7, i 4, p R6) i .R2'
      ${If} $R2 <> 0
        System::Call 'advapi32::SetFileSecurityW(w R7, i 1, p R6) i .R2'
      ${EndIf}
      ${If} $R2 <> 0
        StrCpy $R0 ""
      ${EndIf}
      System::Call 'kernel32::LocalFree(p R6)'
    ${EndIf}
  ${EndIf}
  ${If} $R0 == ""
  ${AndIf} $EarlierInstall == ""
    ; SECURITY: until now somebody else could have put a file there, for example a DLL that the program would load (CWE-367).
    Push $INSTDIR
    Call FolderIsEmpty
    Pop $R2
    ${If} $R2 <> 1
      StrCpy $R0 "$(folderNotEmpty)"
    ${EndIf}
  ${EndIf}
  Push $R0
FunctionEnd
