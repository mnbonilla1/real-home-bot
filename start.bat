@echo off
title REAL HOME S.R.L. - Bot
if not exist node_modules (echo Instalando... & npm install)
node server.js
pause
