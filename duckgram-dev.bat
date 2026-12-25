@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul
title Duckgram - dev-режим (Vite + Electron)

cd /d "%~dp0"

echo.
echo  ============================================
echo   Duckgram - запуск dev-версии
echo   Vite http://localhost:8080 + Electron
echo  ============================================
echo.

taskkill /F /IM Duckgram.exe >nul 2>&1

where node >nul 2>&1
if errorlevel 1 (
    echo  [err] Node.js не найден в PATH
    pause
    exit /b 1
)

node "%~dp0scripts\start-dev.mjs"
if errorlevel 1 (
    echo.
    echo  [err] Dev-версия завершилась с ошибкой
    pause
    exit /b 1
)
