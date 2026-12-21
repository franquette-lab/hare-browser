; FIXTURE DE TEST - mélange d'une étape Ollama ET d'une macro sans rapport (à préserver).
!macro customInstall
  ExecWait '"$INSTDIR\OllamaSetup.exe" /VERYSILENT'
!macroend

!macro customUnInstall
  DeleteRegKey HKCU "Software\HareBrowser\Settings"
!macroend
