# Grounding review sheet: every Tap from the run drawn on the screenshot its plan saw, cropped, labelled, tiled.
# usage: python3 -I analysis/taps.py /root/spike-s0/run out_dir
import json, os, sqlite3, subprocess, sys
run, out = sys.argv[1], sys.argv[2]
os.makedirs(out, exist_ok=True)
db = sqlite3.connect(os.path.join(run, 'steps.sqlite'))
tiles, index = [], []
for sid, instr, sub, after in db.execute("select id, instruction, substeps, screenshot from steps where tool='act' order by id"):
    shot = None
    for x in json.loads(sub or '[]'):
        if x['type'] == 'Planning' and x.get('subType') == 'Plan':
            shot = x.get('screenshot') or shot
        if x['type'] == 'Action Space' and x.get('subType') == 'Tap':
            loc = (x.get('param') or {}).get('locate') or {}
            c = loc.get('center')
            if not c or not shot: continue
            n = len(index)
            cx, cy = int(c[0]), int(c[1])
            label = f"#{n} s{sid}: {loc.get('description','')[:60]}"
            tile = os.path.join(out, f"tap-{n:03d}.png")
            subprocess.run(['convert', os.path.join(run, shot), '-fill', 'none', '-stroke', 'red', '-strokewidth', '3',
                            '-draw', f'circle {cx},{cy} {cx+14},{cy}', '-crop', f'480x200+{max(0,min(1280-480,cx-240))}+{max(0,min(800-200,cy-100))}', '+repage',
                            '-gravity', 'south', '-background', 'white', '-splice', '0x22', '-pointsize', '13', '-fill', 'black', '-stroke', 'none', '-annotate', '+0+3', label, tile], check=True)
            tiles.append(tile)
            index.append({'n': n, 'step': sid, 'instruction': instr, 'locate': loc.get('description'), 'center': c, 'plan_shot': shot, 'after': after})
json.dump(index, open(os.path.join(out, 'taps.json'), 'w'), indent=1)
for i in range(0, len(tiles), 12):
    subprocess.run(['montage', *tiles[i:i+12], '-tile', '3x4', '-geometry', '+4+4', os.path.join(out, f'sheet-{i//12:02d}.png')], check=True)
print(len(tiles), 'taps')
