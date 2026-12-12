#!/usr/bin/env python3
"""Genera e firma i Comandi rapidi di Auscultrix per iPhone (app Comandi).
Aprono la versione web del pannello (tools/web/build.mjs -> docs/app).
Uso: python3 tools/shortcuts/build.py   ->  packaging/shortcuts/*.shortcut
"""
import plistlib, subprocess, uuid, os, sys, urllib.parse

OUT = os.path.join(os.path.dirname(__file__), '..', '..', 'packaging', 'shortcuts')
os.makedirs(OUT, exist_ok=True)

def uid(): return str(uuid.uuid4()).upper()

def ref(u, name, n=0):
    return {'Value': {'string': '￼', 'attachmentsByRange': {'{%d, 1}' % n: {
        'OutputUUID': u, 'OutputName': name, 'Type': 'ActionOutput'}}},
        'WFSerializationType': 'WFTextTokenString'}

def text_with_ref(prefix, u, name, suffix=''):
    return {'Value': {'string': prefix + '￼' + suffix, 'attachmentsByRange': {
        '{%d, 1}' % len(prefix): {'OutputUUID': u, 'OutputName': name, 'Type': 'ActionOutput'}}},
        'WFSerializationType': 'WFTextTokenString'}

def act(ident, params): return {'WFWorkflowActionIdentifier': 'is.workflow.actions.' + ident,
                                'WFWorkflowActionParameters': params}

def build(name, icon_color, actions):
    return {
        'WFWorkflowClientVersion': '2700', 'WFWorkflowMinimumClientVersion': 900,
        'WFWorkflowMinimumClientVersionString': '900',
        'WFWorkflowIcon': {'WFWorkflowIconStartColor': icon_color, 'WFWorkflowIconGlyphNumber': 59771},
        'WFWorkflowTypes': ['NCWidget', 'WatchKit'], 'WFWorkflowInputContentItemClasses': [],
        'WFWorkflowImportQuestions': [], 'WFWorkflowActions': actions,
    }

# I comandi aprono il pannello dell'estensione come pagina web (docs/app, GitHub Pages):
# stesso codice, stesso catalogo, stesso motore. Le voci sono le etichette del pannello.
# "Apri URL" riceve l'indirizzo come testo (provato con `shortcuts run` su macOS).
APP = 'https://loremypsum-cmd.github.io/auscultrix/app/'
def literal(t): return {'Value': {'string': t, 'attachmentsByRange': {}}, 'WFSerializationType': 'WFTextTokenString'}

CHIPS = ['sto alla grande 😊', 'un po’ giù 😢', 'ansioso 😰', 'stanco 😴', 'motivato 💪', 'rilassato 😌']
grp = uid()
acts_umore = [act('choosefrommenu', {'GroupingIdentifier': grp, 'WFControlFlowMode': 0,
                'WFMenuPrompt': 'Come stai, davvero?', 'WFMenuItems': CHIPS})]
for title in CHIPS:
    acts_umore += [
        act('choosefrommenu', {'GroupingIdentifier': grp, 'WFControlFlowMode': 1, 'WFMenuItemTitle': title}),
        act('openurl', {'WFInput': literal(APP + '?mood=' + urllib.parse.quote(title))}),
    ]
acts_umore.append(act('choosefrommenu', {'GroupingIdentifier': grp, 'WFControlFlowMode': 2}))
umore = build('Auscultrix', 4282601983, acts_umore)

u_ask = uid()
citta = build('Auscultrix: città', 4292093695, [
    act('ask', {'WFAskActionPrompt': 'Di quale città vuoi ascoltare la musica? (ad es. Pesaro, Catania, Bologna)',
                'WFInputType': 'Text', 'UUID': u_ask}),
    act('openurl', {'WFInput': text_with_ref(APP + '?city=', u_ask, 'Testo fornito')}),
])

for fname, wf in (('Auscultrix', umore), ('Auscultrix - città', citta)):
    raw = os.path.join(OUT, fname + '.unsigned.shortcut')
    with open(raw, 'wb') as f: plistlib.dump(wf, f, fmt=plistlib.FMT_BINARY)
    out = os.path.join(OUT, fname + '.shortcut')
    r = subprocess.run(['shortcuts', 'sign', '-m', 'anyone', '-i', raw, '-o', out], capture_output=True, text=True)
    os.remove(raw)
    print(fname, 'OK' if r.returncode == 0 else 'ERRORE: ' + r.stderr.strip())
