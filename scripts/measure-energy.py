# 지정한 초 동안 Garden·WindowServer의 CPU(누적 시간 차이)와 GPU(accumulatedGPUTime 차이)를 잰다.
# 사용법: python3 scripts/measure-energy.py 20 이름 [앱 이름, 기본 Garden. npm start·시험용은 Electron]
# 2026-11-22 Aside 발열 조사에서 쓰던 측정 스크립트(aside-tab-atlas 세션 임시 폴더의 heat/measure.py)를 Garden용으로 옮겼다
import re, subprocess, sys, time, json

secs = float(sys.argv[1]); label = sys.argv[2] if len(sys.argv) > 2 else ''
appName = sys.argv[3] if len(sys.argv) > 3 else 'Garden'

def cpu():
    out = {}
    for line in subprocess.run(['ps', '-Ao', 'pid=,time=,command='], capture_output=True, text=True).stdout.splitlines():
        m = re.match(r'\s*(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s+(.*)', line)
        if m:
            pid, d, h, mi, s, cmd = m.groups()
            out[pid] = (int(d or 0) * 86400 + int(h or 0) * 3600 + int(mi) * 60 + float(s), cmd)
    return out

def gpu():
    raw = subprocess.run('ioreg -r -c AGXDeviceUserClient -w0 -a | plutil -convert json -o - -', shell=True, capture_output=True, text=True).stdout
    out = {}
    for e in json.loads(raw):
        m = re.match(r'pid (\d+)', e.get('IOUserClientCreator', ''))
        if m: out[m.group(1)] = out.get(m.group(1), 0) + sum(u.get('accumulatedGPUTime', 0) for u in e.get('AppUsage', []) or [])
    return out

def name(cmd):
    exe = cmd.split(' --')[0]
    if f'/{appName} Helper' in exe or f'/{appName}.app/' in exe or exe.endswith(f'/{appName}'):
        if '--type=gpu-process' in cmd: return f'{appName} GPU'
        if '--type=renderer' in cmd: return f'{appName} renderer'
        if '--type=' in cmd: return f'{appName} util'
        if 'server.js' in cmd or 'ELECTRON_RUN_AS_NODE' in cmd: return f'{appName} server'
        return f'{appName} main'
    base = exe.split('/')[-1]
    return 'WindowServer' if base.startswith('WindowServer') else base[:30]

c0, g0, t0 = cpu(), gpu(), time.time()
time.sleep(secs)
c1, g1, dt = cpu(), gpu(), time.time() - t0
rows = []
for pid, (t, cmd) in c1.items():
    d = t - c0[pid][0] if pid in c0 else t
    g = (g1.get(pid, 0) - g0.get(pid, 0)) / 1e9 if pid in g0 else 0
    rows.append((d / dt * 100, g / dt * 100, pid, name(cmd)))
rows.sort(reverse=True)
app = [r for r in rows if r[3].startswith(appName + ' ')]
ws = next((r for r in rows if r[3] == 'WindowServer'), (0, 0))
print(f'[{label}] {secs:.0f}s  {appName} 합계 CPU {sum(r[0] for r in app):.1f}% GPU {sum(r[1] for r in app):.1f}%  ·  WindowServer CPU {ws[0]:.1f}% GPU {ws[1]:.1f}%')
for r in [r for r in rows if r[0] > 2 or r[1] > 2][:9]: print(f'  cpu {r[0]:5.1f}  gpu {r[1]:5.1f}  {r[2]:>6} {r[3]}')
