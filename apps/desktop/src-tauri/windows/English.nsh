; Every text of the installer and the uninstaller, in English (KWB-11).
; Read by installer.nsi, once for the language "English". Tauri writes a copy of this file beside the
; finished script, so nothing here may include another file.
;
; "{{product_name}}" in the first four is replaced by Tauri's own code in utils.nsh.
; SECURITY: these texts must stay honest. They say what this build does not protect against, and they never
; ask anybody to switch off a protection of Windows (docs/fork/windows-desktop-plan.md, row KWB-29 for the pipe).

LangString appRunning ${LANG_ENGLISH} "{{product_name}} is still open. Close it, then try again. Nothing was changed."
LangString appRunningOkKill ${LANG_ENGLISH} "{{product_name}} is open and has to be closed first.$\n$\nChoose OK to close it. Agents that are running go on in the background services."
LangString failedToKillApp ${LANG_ENGLISH} "{{product_name}} could not be closed. Close it yourself, then try again. Nothing was changed."
LangString noPermissionToCloseApp ${LANG_ENGLISH} "{{product_name}} was started as administrator, so it cannot be closed from here. Close it yourself, then try again. Nothing was changed."

; Welcome page.
LangString welcomeTitle ${LANG_ENGLISH} "${PRODUCTNAME} ${VERSION}, an unofficial test build"
LangString welcomeText ${LANG_ENGLISH} "This is a changed copy of the Kairos IDE for Windows 11 (64-bit). The author of the original did not make or check it and does not support it.$\n$\nPlease read this first:$\n$\n- It is an unofficial test build and it is not signed. Use it only if you built it yourself or trust the person who did.$\n$\n- It adds no sandbox. Agents run with your rights.$\n$\n- Other accounts on this PC can reach its background services. Until a later version (KWB-29), only a secret key in your user folder protects them.$\n$\nIt is installed for your account only."
LangString updateText ${LANG_ENGLISH} "This replaces the program that is already installed in$\n$EarlierInstall$\n$\nYour projects, history and settings stay. The background services keep running in their old version. This build cannot move them to the new one by itself yet (KWB-25).$\n$\nThis is an unofficial test build and it is not signed. It adds no sandbox: agents run with your rights. Other accounts on this PC can reach its background services, and only a secret key in your user folder protects them (KWB-29)."

; Licence page.
LangString licenseTitle ${LANG_ENGLISH} "Licence"
LangString licenseSubtitle ${LANG_ENGLISH} "This is free software under the GNU Affero General Public License, version 3."
LangString licenseTop ${LANG_ENGLISH} "Press Page Down to see the rest of the licence."
LangString licenseBottom ${LANG_ENGLISH} "You do not have to accept this licence to install or run the program (section 9). It gives you rights, and it applies when you pass the program on or change it. The source code is named in licenses\SOURCE.txt."

; Folder page.
LangString folderPageText ${LANG_ENGLISH} "The program is installed into this folder, for your account only. Choose a new or empty folder on a drive of this PC. Your projects and your history are kept somewhere else."
LangString folderNotLocal ${LANG_ENGLISH} "This is not a folder on a drive of this PC. Choose a full path such as C:\Tools\${PRODUCTNAME}. A network folder does not work."
LangString folderIsDrive ${LANG_ENGLISH} "This is a whole drive. Choose a folder on it."
LangString folderTooLong ${LANG_ENGLISH} "This folder's path is too long. It may have at most ${LONGEST_FOLDER} characters, because Windows limits the length of the files in it."
LangString folderTouchesData ${LANG_ENGLISH} "This folder is, contains or lies inside the folder with your ${PRODUCTNAME} data. The program and the data need separate folders, so that an update cannot delete your data. Choose another folder."
LangString folderDataUnknown ${LANG_ENGLISH} "The folder for your ${PRODUCTNAME} data could not be found. If the environment variable KAIROS_SUPPORT is set, it must be a full path on a drive of this PC."
LangString folderNotEmpty ${LANG_ENGLISH} "This folder already holds something else. An update and the uninstaller delete files in the program's folder, so it must be new or empty. Choose another folder."
LangString folderOtherInstall ${LANG_ENGLISH} "${PRODUCTNAME} is already installed in $EarlierInstall. An update goes there. To move the program, uninstall it first. Your data stays."
LangString folderNotCreated ${LANG_ENGLISH} "This folder could not be created. You may not have the right to write there. Choose another folder."
LangString folderNotPrivate ${LANG_ENGLISH} "Windows could not limit this folder to your account, so other people on this PC could change the program there. Choose a folder in your user folder, or on a drive with the NTFS file system."

; Reasons to stop before anything is copied.
LangString alreadyOpen ${LANG_ENGLISH} "Another installer or uninstaller of ${PRODUCTNAME} is open. Finish that one first."
LangString needs64Bit ${LANG_ENGLISH} "${PRODUCTNAME} needs Windows 11 on a 64-bit PC (x64)."
LangString needsWebView2 ${LANG_ENGLISH} "${PRODUCTNAME} shows its window with Microsoft Edge WebView2, and that is missing on this PC. Windows 11 normally has it.$\n$\nInstall the $\"Evergreen$\" WebView2 Runtime from Microsoft's web page (developer.microsoft.com/microsoft-edge/webview2), then start this installer again. This installer downloads nothing itself, and nothing was changed."
LangString drillOnly ${LANG_ENGLISH} "This is a drill package for testing the installer. It starts only when the environment variables KAIROS_SUPPORT and KAIROS_SERVICE_LABEL_PREFIX are set, so that it cannot touch a real installation. Nothing was changed."
LangString newerInstalled ${LANG_ENGLISH} "A newer version of ${PRODUCTNAME} is installed: $R0. This installer holds ${VERSION}.$\n$\nAn older version cannot be installed over a newer one, because it may not understand your data any more. Nothing was changed. To go back, uninstall the newer version first."

; While files are replaced.
LangString filesInUse ${LANG_ENGLISH} "Files of the installed version are in use. Close ${PRODUCTNAME} and every window that shows this folder, then choose Retry:$\n$\n$INSTDIR"
LangString filesMissing ${LANG_ENGLISH} "Not every file could be written. The drive can be full, or a virus scanner can have stopped it."
LangString putBack ${LANG_ENGLISH} "The installation did not finish, so the version that was installed before was put back. You can go on using it, and start this installer again later."
LangString nothingInstalled ${LANG_ENGLISH} "The installation did not finish, so its files were deleted again. ${PRODUCTNAME} is not installed."
LangString notComplete ${LANG_ENGLISH} "The installation did not finish, and the program is not complete now. Close every window that shows this folder and start this installer again. Your data was not touched.$\n$\n$INSTDIR"
LangString oldFilesLeft ${LANG_ENGLISH} "Some old files could not be deleted. They do no harm, and the next installation tries again:"
LangString createDesktop ${LANG_ENGLISH} "Create a shortcut on the desktop"

; Uninstaller.
LangString confirmTitle ${LANG_ENGLISH} "Uninstall ${PRODUCTNAME}"
LangString confirmSubtitle ${LANG_ENGLISH} "Your projects and your history stay unless you tick the box."
LangString confirmText ${LANG_ENGLISH} "This removes the program, its background services, its secret keys, its settings and stored pages in Microsoft Edge WebView2, and its shortcuts. Your own repositories are never touched."
LangString deleteAppData ${LANG_ENGLISH} "Also delete my ${PRODUCTNAME} data"
LangString deleteAppDataNote ${LANG_ENGLISH} "The data is the list of projects, the history, the logs, the terminal recordings, and the repositories that ${PRODUCTNAME} made itself for projects without one. Recordings hold everything that agents printed, which can include passwords. Without the tick all this stays on this PC. Deleted data cannot be brought back."
LangString notOurFolder ${LANG_ENGLISH} "This folder does not look like an installation of ${PRODUCTNAME}, so nothing was deleted:$\n$\n$INSTDIR"
LangString dataNotApart ${LANG_ENGLISH} "The folder for your ${PRODUCTNAME} data cannot be found, or it shares a folder with the program or with its web view, which the uninstaller deletes. Nothing was changed.$\n$\nLook at the environment variable KAIROS_SUPPORT: if it is set, it must be a full path of a folder that holds only your data."
LangString servicesFirst ${LANG_ENGLISH} "Removing the background services:"
LangString servicesMissing ${LANG_ENGLISH} "The program that removes the background services is missing in the installation folder. Nothing was changed.$\n$\nInstall ${PRODUCTNAME} again over this folder, then uninstall it."
LangString askDrain ${LANG_ENGLISH} "Agents or terminals are still running.$\n$\nEnd them and uninstall ${PRODUCTNAME}? Work that they did not save is lost.$\n$\nChoose No to keep everything as it is."
LangString askForce ${LANG_ENGLISH} "The background services do not answer, or an agent did not end in time, so something may still be running.$\n$\nStop the services and everything they started, and uninstall ${PRODUCTNAME}? Work that was not saved is lost.$\n$\nChoose No to keep the program as it is."
LangString stoppedAgents ${LANG_ENGLISH} "Agents or terminals are still running, so ${PRODUCTNAME} was not uninstalled. Start the uninstaller again when they are done, or add /DRAIN to end them."
LangString stoppedNoAnswer ${LANG_ENGLISH} "The background services do not answer, or an agent did not end in time, so ${PRODUCTNAME} was not uninstalled. Add /FORCE to stop them anyway."
LangString servicesFailed ${LANG_ENGLISH} "The background services could not be removed completely, so the program files stay. The report of the services, in the list of the window or on the console, says what is left. It is safe to start the uninstaller again."
LangString programLeft ${LANG_ENGLISH} "The background services are gone, but a file of the program could not be deleted. Close every window that uses it, then start the uninstaller again:"
LangString filesLeft ${LANG_ENGLISH} "The program is uninstalled, but something is left in this folder. If nothing of yours is in it, you can delete it yourself:"
