@echo off
rem 手動啟動 LocalMD（測試用）。啟動後開啟 http://localhost:5080
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
    python -m venv .venv
    ".venv\Scripts\python.exe" -m pip install -q -r requirements.txt
)
".venv\Scripts\python.exe" serve.py %*
