; FIXTURE DE TEST - reconstitution PLAUSIBLE de l'ancien build/installer.nsh (le fichier réel n'a jamais été versionné).
; Sert uniquement à vérifier que l'audit repère bien une page « Local AI Assistant (Ollama) ».
!include nsDialogs.nsh
!include LogicLib.nsh
Var OllamaCheckbox
Var OllamaEnabled

!macro customPageAfterChangeDir
  Page custom OllamaPageCreate OllamaPageLeave
!macroend

Function OllamaPageCreate
  nsDialogs::Create 1018
  ${NSD_CreateLabel} 0 0 100% 24u "Local AI Assistant (Ollama)"
  ${NSD_CreateCheckbox} 0 30u 100% 12u "Enable local AI features"
  Pop $OllamaCheckbox
  nsDialogs::Show
FunctionEnd

Function OllamaPageLeave
  ${NSD_GetState} $OllamaCheckbox $OllamaEnabled
FunctionEnd

!macro customInstall
  ${If} $OllamaEnabled == ${BST_CHECKED}
    inetc::get "https://ollama.com/download/OllamaSetup.exe" "$TEMP\OllamaSetup.exe"
    ExecWait '"$TEMP\OllamaSetup.exe" /VERYSILENT'
  ${EndIf}
!macroend
