@echo off
cd /d "%~dp0"
bun run "%~dp0server.ts" --open
