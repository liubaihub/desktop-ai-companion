from pathlib import Path
from PIL import Image, ImageDraw

root = Path(__file__).resolve().parent.parent / 'docs' / 'validation-3d'
names = ['neutral', 'happy', 'sad', 'angry', 'surprised', 'relaxed']
sheet = Image.new('RGB', (900, 840), '#253550')
for i, name in enumerate(names):
    frame = Image.open(root / f'expression-{name}.png').convert('RGB')
    frame.thumbnail((300, 400))
    x, y = (i % 3) * 300, (i // 3) * 420
    sheet.paste(frame, (x + (300 - frame.width) // 2, y))
    ImageDraw.Draw(sheet).text((x + 20, y + 401), name, fill='white')
sheet.save(root / 'expressions-overview.png')
