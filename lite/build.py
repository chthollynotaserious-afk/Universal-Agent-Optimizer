"""python lite/build.py node-v24.24.0-win-x64.zip output.zip"""
import hashlib
import sys
import zipfile
from pathlib import Path

here = Path(__file__).resolve().parent
root = here.parent
source, dest = map(Path, sys.argv[1:])
prefix = 'node-v24.24.0-win-x64/'
digest = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
if hashlib.sha256(source.read_bytes()).hexdigest() != digest:
    raise SystemExit('Bad Node archive SHA256')
actions = dict(首次使用='setup', 启动优化='start', 停止优化='stop', 查看节省情况='stats', 恢复原配置='restore')
with zipfile.ZipFile(source) as node, zipfile.ZipFile(dest,'w') as z:
    def add(name, data):
        info = zipfile.ZipInfo(name, (2026,12,31,0,0,0))
        z.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED)
    for name, action in actions.items():
        cmd = f'''@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "NODE_OPTIONS="
set "NODE_PATH="
"%~dp0runtime\\node.exe" "%~dp0runtime\\lite.mjs" {action}
set "rc=%errorlevel%"
if not defined UAO_LITE_TEST pause
exit /b %rc%
'''
        add(name+'.cmd', cmd.replace('\n','\r\n').encode('ascii'))
    add('使用说明.html', (here/'guide.html').read_bytes())
    add('runtime/node.exe', node.read(prefix+'node.exe'))
    add('runtime/NODE-LICENSE.txt', node.read(prefix+'LICENSE'))
    add('runtime/LICENSE.txt', (root/'LICENSE').read_bytes())
    add('runtime/package.json', b'{"private":true,"type":"module"}')
    add('runtime/lite.mjs', (here/'lite.mjs').read_bytes())
    for name in (here/'runtime.txt').read_text().splitlines():
        add('runtime/'+name, (root/name).read_bytes())
print(hashlib.sha256(dest.read_bytes()).hexdigest(), dest.name)
