!macro customInstall
  ; Best-effort: if Node.js/npm is available, install 9router globally so LucidCode can auto-start it.
  ; Non-fatal: installer continues even if npm/network/permissions are unavailable.
  ; Provider/model configuration in 9router must still be completed by the user.
  DetailPrint "LucidCode: checking for Node.js/npm to set up local service (9router)..."
  nsExec::ExecToLog 'cmd.exe /d /s /c "where npm >nul 2>nul && npm install -g 9router --no-audit --no-fund || echo LucidCode: npm not found or 9router install skipped (you can install Node.js and run: npm i -g 9router)"'
!macroend
