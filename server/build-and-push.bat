@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "DEFAULT_USER=llllalex"
set "DEFAULT_TAG=1.0.0"
set "IMAGE_NAME=hanime1-download-server"

set "FILE_USER="
set "FILE_TAG="
if exist ".env" (
    for /f "usebackq tokens=1,2 delims==" %%a in (".env") do (
        if /i "%%a"=="DOCKERHUB_USER" set "FILE_USER=%%b"
        if /i "%%a"=="IMAGE_TAG" set "FILE_TAG=%%b"
    )
)

set "USER_NAME=%~2"
if "%USER_NAME%"=="" set "USER_NAME=%DOCKERHUB_USER%"
if "%USER_NAME%"=="" set "USER_NAME=%FILE_USER%"
if "%USER_NAME%"=="" set "USER_NAME=%DEFAULT_USER%"

set "TAG=%~1"
if "%TAG%"=="" set "TAG=%IMAGE_TAG%"
if "%TAG%"=="" set "TAG=%FILE_TAG%"
if "%TAG%"=="" set "TAG=%DEFAULT_TAG%"

set "IMAGE=%USER_NAME%/%IMAGE_NAME%"

where docker >nul 2>nul
if errorlevel 1 (
    echo 错误: 未找到 docker，请先安装 Docker Desktop
    pause
    exit /b 1
)

echo ==^> 构建镜像: %IMAGE%:%TAG% 与 %IMAGE%:latest
docker build --build-arg APP_VERSION=%TAG% -t %IMAGE%:%TAG% -t %IMAGE%:latest .
if errorlevel 1 (
    echo 构建失败
    pause
    exit /b 1
)

echo ==^> 登录 Docker Hub（如已登录会自动跳过凭据输入）
docker login
if errorlevel 1 (
    echo 登录失败
    pause
    exit /b 1
)

echo ==^> 推送 %IMAGE%:%TAG%
docker push %IMAGE%:%TAG%
if errorlevel 1 (
    echo 推送失败
    pause
    exit /b 1
)

if /i not "%TAG%"=="latest" (
    echo ==^> 推送 %IMAGE%:latest
    docker push %IMAGE%:latest
)

> ".env" echo DOCKERHUB_USER=%USER_NAME%
>> ".env" echo IMAGE_TAG=%TAG%
echo ==^> 已写入 .env: DOCKERHUB_USER=%USER_NAME%, IMAGE_TAG=%TAG%

echo.
echo 完成！部署: docker compose pull ^&^& docker compose up -d
echo API Key: docker logs hanime1-download-server  ^(或 ./data/api-key.txt^)
pause
