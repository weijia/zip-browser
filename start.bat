@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0"
title Local ZIP Browser Launcher

rem ===== Settings: change PORT here if 4174 is already used =====
set "PORT=4174"
rem Local browser always uses 127.0.0.1; the listen address is ZIP_BROWSER_HOST, not this URL.
set "URL=http://127.0.0.1:%PORT%/"
set "PROBE=http://127.0.0.1:%PORT%/health"
set "NPM_REGISTRY=https://registry.npmmirror.com"

rem ===== libuv thread pool: default 4 threads is not enough =====
rem A directory scan (scan-jobs) issues stat/readdir through the same pool the
rem page uses for /api/list. With 4 threads a big scan starves every interactive
rem request and the UI looks frozen. 16 leaves 12 threads for the page while
rem scan-jobs keeps its own in-flight stats at 4.
set "UV_THREADPOOL_SIZE=16"

rem ===== Optional LAN access: uncomment the next two lines and set a STRONG code =====
rem 1) bind to all NICs (or set a single LAN IP, which is safer); 2) require an access code.
rem set "ZIP_BROWSER_HOST=0.0.0.0"
rem set "ZIP_BROWSER_ACCESS_CODE=CHANGE_ME_TO_A_STRONG_CODE"
rem Windows Firewall (admin, once):
rem   netsh advfirewall firewall add rule name="ZipBrowser 4174" dir=in action=allow protocol=TCP localport=4174 remoteip=192.168.1.0/24
rem Then other machines open http://LAN-IP:4174/ (user: any, password: the code above).
rem NOTE: plain HTTP on a LAN. Never expose this port to the public Internet.
set "NO_BROWSER="
if /i "%~1"=="--no-browser" set "NO_BROWSER=1"

echo.
echo  ==========================================================
echo   Local ZIP Browser - disks and encrypted ZIP explorer
echo  ==========================================================
echo.

rem ===== Resolve Node.js: PATH first, then fnm-managed default =====
where node >nul 2>nul
if errorlevel 1 (
  rem fnm.exe is on PATH, but its Node shim is normally injected by `fnm env`
  rem from a PowerShell profile - a double-clicked .bat never runs that profile.
  rem Fall back to the fnm installation directory directly.
  where fnm >nul 2>nul
  if not errorlevel 1 (
    if defined FNM_DIR (
      set "FNM_ROOT=!FNM_DIR!"
    ) else (
      set "FNM_ROOT=%APPDATA%\fnm"
    )
    if defined FNM_ROOT (
      if exist ".node-version" (
        for /f "usebackq delims=" %%V in (".node-version") do set "FNM_VER=%%V"
      ) else if exist ".nvmrc" (
        for /f "usebackq delims=" %%V in (".nvmrc") do set "FNM_VER=%%V"
      ) else (
        for /f "usebackq delims=" %%V in (`fnm default 2^>nul`) do set "FNM_VER=%%V"
      )
      if not defined FNM_VER (
        for /d %%D in ("!FNM_ROOT!\node-versions\v*") do set "FNM_VER=%%~nxD"
      )
      if defined FNM_VER (
        if exist "!FNM_ROOT!\node-versions\!FNM_VER!\installation\node.exe" (
          set "PATH=!FNM_ROOT!\node-versions\!FNM_VER!\installation;!PATH!"
          echo  [i] Node.js not on PATH; using fnm !FNM_VER! from !FNM_ROOT!
        )
      )
    )
  )
)

where node >nul 2>nul
if errorlevel 1 (
  echo  [ERROR] Node.js was not found in PATH.
  echo          Please install Node.js 18+ from https://nodejs.org/
  echo.
  if not defined NO_BROWSER pause
  exit /b 1
)
for /f "delims=" %%v in ('node -v') do set "NODEVER=%%v"
echo  [1/3] Runtime      : !NODEVER!

if exist "node_modules\@zip.js\zip.js\package.json" (
  echo  [2/3] Dependencies : OK
) else (
  echo  [2/3] Installing dependencies, please wait ...
  call npm install --registry=%NPM_REGISTRY% --no-audit --no-fund
  if errorlevel 1 (
    echo  [ERROR] npm install failed. Run "npm install" manually in this folder.
    echo.
    if not defined NO_BROWSER pause
    exit /b 1
  )
  echo  [2/3] Dependencies : installed
)

rem ===== Probe: is OUR server already listening on this port? =====
rem Every probe must give up on its own: if something accepts the connection but
rem never answers (a zombie listener, a paused process), http.get would wait
rem forever and this launcher would sit on one line with no way out.
set "PROBE_JS=const q=require('http').get('%PROBE%',r=>{let s='';r.on('data',d=>s+=d);r.on('end',()=>process.exit(r.statusCode===200&&s.includes('ok')?0:1))});q.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),2000)"
set "READY=0"
node -e "%PROBE_JS%" >nul 2>nul
if not errorlevel 1 set "READY=1"

if "!READY!"=="1" (
  echo  [3/3] Server       : already running on port %PORT%
) else (
  echo  [3/3] Server       : starting in a minimized window ...
  echo        waiting for it to answer, up to 30 seconds ...
  start "ZipBrowserServer" /min cmd /k node server\index.js
  for /L %%i in (1,1,15) do (
    if "!READY!"=="0" (
      ping -n 2 127.0.0.1 >nul
      node -e "%PROBE_JS%" >nul 2>nul
      if not errorlevel 1 set "READY=1"
    )
  )
)

echo.
if "!READY!"=="0" (
  echo  [WARN] Server did not respond within 30 seconds.
  echo         Check the minimized "ZipBrowserServer" window for errors.
  echo         If port %PORT% is held by something else, change PORT at the top of this file.
) else (
  echo  [OK]   !URL!
  echo.
  echo  To stop: close the "ZipBrowserServer" window, or run stop.bat
  if not defined NO_BROWSER start "" "!URL!"
)
echo.
if not defined NO_BROWSER timeout /t 5 /nobreak >nul 2>nul
exit /b 0
