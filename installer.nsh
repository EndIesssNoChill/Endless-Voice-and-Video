; Custom NSIS styling for Endless Voice & Video — dark grey wizard panels + light text.
; electron-builder includes this via the nsis "include" option.
; (The progress bar stays the Windows-standard control — classic NSIS can't recolor
;  a themed progressbar reliably — but every panel/background/text goes dark grey.)

!include "WinMessages.nsh"
!include "LogicLib.nsh"

!define EVV_BG    0x241c1c   ; NSIS SetCtlColors wants BGR → this renders as #1c1c24 grey
!define EVV_TEXT  0xf6f0f0   ; renders as #f0f0f6 near-white

; Recolor the whole window + all child controls to grey/light every time the GUI
; (re)initializes and on each page show.
!macro EVV_Recolor
  ; parent dialog
  SetCtlColors $HWNDPARENT ${EVV_TEXT} ${EVV_BG}
  ; walk visible child controls and tint them too
  System::Call 'user32::GetWindow(p $HWNDPARENT, i 5) p .r0'  ; GW_CHILD = 5
  ${While} $0 <> 0
    SetCtlColors $0 ${EVV_TEXT} ${EVV_BG}
    System::Call 'user32::GetWindow(p r0, i 2) p .r0'         ; GW_HWNDNEXT = 2
  ${EndWhile}
  ; force a repaint
  System::Call 'user32::InvalidateRect(p $HWNDPARENT, p 0, i 1)'
!macroend

!macro customInit
  !insertmacro EVV_Recolor
!macroend

!macro customInstall
  !insertmacro EVV_Recolor
!macroend

; electron-builder lets us add code to its GUI-init via this macro (don't redefine
; .onGUIInit — MUI already owns it).
!macro customGuiInit
  !insertmacro EVV_Recolor
!macroend
