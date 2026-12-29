"""Run a controlled burst of verified taps on a virtual display while observing focus/IME."""
import os, sys, time, json, subprocess as sp
from pathlib import Path

root = Path(__file__).resolve().parent.parent
os.chdir(root)
os.environ['ADB'] = str(root / '.tools/platform-tools/adb')
sys.path.insert(0, str(root))
from probe import session, tap, log

def req_shot(r: Path, timeout: float = 3.5):
    before = len(list(r.glob('shot-*.jpg')))
    (r / 'shot').touch()
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        shots = sorted(r.glob('shot-*.jpg'))
        if len(shots) > before:
            return shots[-1]
        time.sleep(0.08)
    raise SystemExit('Timed out waiting for fresh sequenced screenshot')

def main():
    run_id = sys.argv[1]
    nx = float(sys.argv[2])
    ny = float(sys.argv[3])
    count = int(sys.argv[4]) if len(sys.argv) > 4 else 3
    interval = float(sys.argv[5]) if len(sys.argv) > 5 else 2.2

    r, m = session(run_id)
    obs_proc = sp.Popen(
        [sys.executable, str(root / 'observe.py'), run_id, str(count * 5 + 4), '0.6'],
        stdout=sp.PIPE, stderr=sp.STDOUT, text=True
    )
    results = []
    try:
        for i in range(1, count + 1):
            before_shot = req_shot(r)
            t0 = time.time()
            tap(r, m, nx, ny)
            time.sleep(interval)
            after_shot = req_shot(r)
            results.append(dict(idx=i, at=t0, before=before_shot.name, after=after_shot.name))
            print(f'Tap {i}/{count}: {before_shot.name} -> {after_shot.name}', flush=True)
    finally:
        time.sleep(1.0)
        obs_proc.terminate()
        try:
            out, _ = obs_proc.communicate(timeout=3)
        except sp.TimeoutExpired:
            obs_proc.kill()
            out, _ = obs_proc.communicate()
        print('---OBSERVE---')
        print(out.strip())
    (r / 'burst_summary.json').write_text(json.dumps(results, indent=2))
    print('Saved burst_summary.json')

if __name__ == '__main__':
    main()
