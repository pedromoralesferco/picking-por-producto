"""Genera el PDF del instructivo a partir del .md.

Uso (necesita: pip install markdown xhtml2pdf pymdown-extensions):
    python notif/generar_pdf.py notif/Instructivo_Notificaciones_WhatsApp.md notif/Instructivo_Notificaciones_WhatsApp.pdf

El diagrama se toma de notif/img/flujo-notificaciones.png. La segunda línea
del .md (fecha · autor) sale en gris.
"""
import pathlib
import re
import sys

import markdown
from xhtml2pdf import pisa

src = pathlib.Path(sys.argv[1]).resolve()
out = pathlib.Path(sys.argv[2]).resolve()
md = src.read_text(encoding="utf-8")

# Glifos que las fuentes base del PDF no traen
md = md.replace("→", "&gt;").replace("- [ ] ", "- ")

# xhtml2pdf pierde la numeración cuando un paso trae código adentro: se aplana
# todo (sin sangría) y los pasos numerados pasan a párrafos con su número.
lineas = []
for l in md.split("\n"):
    l = l.lstrip(" ")
    m = re.match(r"^(\d+)\. (.*)$", l)
    previa = lineas[-1] if lineas else ""
    if m:
        lineas += ["", f"**{m.group(1)}.** {m.group(2)}"]
    elif l.startswith("- ") and not previa.startswith("- "):
        lineas += ["", l]
    else:
        lineas.append(l)
md = "\n".join(lineas)

html_body = markdown.markdown(md, extensions=["tables", "sane_lists", "pymdownx.superfences"])

img = (src.parent / "img" / "flujo-notificaciones.png").as_posix()
html_body = re.sub(r'<img alt="([^"]*)" src="[^"]*" />',
                   lambda m: f'<img src="{img}" width="500" height="187" />', html_body)

# Línea de fecha · autor (primer párrafo) en gris
html_body = re.sub(r"<p>([^<]*·[^<]*)</p>", r'<p class="byline">\1</p>', html_body, count=1)

titulo = re.search(r"<h1>(.*?)</h1>", html_body)
titulo = titulo.group(1) if titulo else src.stem

css = """
@page { size: letter; margin: 2cm 2cm 2cm 2cm;
        @frame footer { -pdf-frame-content: pie; bottom: 1cm; margin-left: 2cm; margin-right: 2cm; height: 1cm; } }
body { font-family: Helvetica; font-size: 10pt; line-height: 1.35; color: #1a1a1a; }
h1 { font-size: 18pt; margin: 0 0 4pt 0; color: #111; }
h2 { font-size: 13pt; margin: 16pt 0 6pt 0; padding-bottom: 3pt; border-bottom: 0.5pt solid #bbbbbb; color: #111; }
p { margin: 0 0 6pt 0; }
.byline { color: #666666; font-size: 9pt; margin-bottom: 10pt; }
code { font-family: Courier; font-size: 8.5pt; background-color: #f1f1f1; }
pre { font-family: Courier; font-size: 8pt; background-color: #f4f4f4; border: 0.5pt solid #dddddd;
      padding: 5pt; margin: 4pt 0 8pt 0; }
pre code { background-color: #f4f4f4; }
table { width: 100%; margin: 4pt 0 10pt 0; }
th { background-color: #eeeeee; font-weight: bold; text-align: left; padding: 3pt 4pt;
     border: 0.5pt solid #cccccc; font-size: 9pt; }
td { padding: 3pt 4pt; border: 0.5pt solid #cccccc; font-size: 9pt; vertical-align: top; }
td code { font-size: 7.5pt; }
ul, ol { margin: 0 0 6pt 0; }
li { margin-bottom: 3pt; }
.pie { font-size: 8pt; color: #888888; text-align: center; }
"""
html = f"""<html><head><meta charset="utf-8"><style>{css}</style></head><body>
<div id="pie" class="pie">{titulo} · página <pdf:pagenumber/> de <pdf:pagecount/></div>
{html_body}</body></html>"""

with open(out, "wb") as f:
    res = pisa.CreatePDF(html, dest=f, encoding="utf-8")
print("errores:", res.err)
